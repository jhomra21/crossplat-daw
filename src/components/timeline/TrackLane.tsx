import { createMemo, createSignal, type Accessor, type Component, For, Show } from 'solid-js'
import type { TimeSignature, Track } from '@daw-browser/timeline-core/types'
import { useAppPreferences } from '~/context/app-preferences'
import { selectTimelineGridIntervals } from '~/lib/timeline-view'
import { clipAppearance } from '~/lib/clip-appearance'
import { resolveClipColor } from '~/lib/clip-color'
import { clipRangeOverlap, type TimelineRangeSelection } from '~/lib/timeline-range-selection'
import ClipComponent, { type ClipContextMenuActions } from './ClipComponent'
import type { ClipCanvas } from './clip-canvas'
import { DrawnWindow } from './DrawnWindow'
import CrossfadeOverlay from './CrossfadeOverlay'
import type { ClipFadeCrossfade } from './ClipFadeOverlay'
import AutomationLane from './automation-lane'
import { FrozenLaneOverlay } from './FrozenLaneOverlay'
import { createAutomationTarget, type AutomationEnvelope, type AutomationParameterSelection } from '@daw-browser/shared'
import TimelineContextMenu, { type TimelineContextMenuItem } from './context-menu/timeline-context-menu'
import type { GroupClipOverviewSegment, TimelineTrackLayoutRow } from '~/lib/timeline-track-layout'
import { normalizeClipFades, type ClipFadeSide, type ClipFades } from '@daw-browser/timeline-core/clip-fades'
import { resolveTrackCrossfades, trackCrossfadeLimits, withCrossfade } from '@daw-browser/timeline-core/clip-crossfades'
import type { AudioPcmSourceResolver } from '~/lib/audio-pcm-source-resolver'
import { intersectTimelineRangeWithViewport, type DrawnTimelineWindow, type TimelineViewportRange } from '~/lib/timeline-viewport-geometry'
import { isClipWithinRenderRange } from './clip-render-range'
import { quantizeSecToGrid } from '~/lib/timeline-utils'
import type { TimeCommands } from '~/lib/timeline-section-edit'
import { RECORDING_TARGET_FINISHING, RECORDING_TARGET_LOCKED_BADGE, RECORDING_TARGET_LOCKED_REASON, type RecordingTargetLock } from '~/lib/track-recording-target'

type TrackLaneProps = {
  track: Track
  layout: Pick<TimelineTrackLayoutRow, 'topPx' | 'heightPx' | 'clipLaneHeightPx' | 'automationHeightPx'>
  groupClipOverview: GroupClipOverviewSegment[]
  selectedClipIds: Set<string>
  clipTabStopId: string | undefined
  rangeSelection: TimelineRangeSelection | null
  onClipPointerDown: (trackId: Track['id'], clipId: string, e: PointerEvent) => void
  onClipPointerUp: (trackId: Track['id'], clipId: string, e: PointerEvent) => void
  onClipResizeStart: (trackId: Track['id'], clipId: string, edge: 'left' | 'right', e: PointerEvent) => void
  isDropTarget?: Accessor<boolean>
  onClipDblClick?: (trackId: Track['id'], clipId: string) => void
  clipContextMenu: ClipContextMenuActions
  onRetryMedia: (clipId: string) => void
  onReplaceMedia: (trackId: Track['id'], clipId: string) => void
  onRemoveMissingMedia: (trackId: Track['id'], clipId: string) => void
  unplayableReason: (clipId: string) => string | undefined
  resolveAudioSource: AudioPcmSourceResolver
  onAddMidiClip?: (trackId: Track['id'], startSec: number) => void
  onDeleteTrack?: (trackId: Track['id']) => void
  onDuplicateTrack?: (trackId: Track['id']) => void
  timeCommands?: TimeCommands
  recordingTargetLock: RecordingTargetLock
  bpm: number
  timeSignature: TimeSignature
  pixelsPerSecond: number
  drawn: DrawnTimelineWindow
  mounted: DrawnTimelineWindow
  runwayRange: TimelineViewportRange
  clipCanvas: ClipCanvas
  // The lane's place on the clip canvas, and that of any other lane.
  canvasTopPx: number
  laneCanvasTopPx: (trackId: Track['id']) => number
  // Clips being dragged, with the track each came from: its lane keeps the element until the drop.
  draggedFrom: ReadonlyMap<string, Track['id']>
  // Those that came from this track and are over another one now.
  draggedAway: ReadonlyArray<{ clip: Track['clips'][number]; track: Track }>
  timeToX: (timeSec: number) => number
  clientXToTime: (clientX: number) => number
  gridEnabled: boolean
  gridDenominator: number
  devicePixelRatio: number
  waveformVisible?: boolean
  canEditClipFades: (clipId: string) => boolean
  onCommitClipFades: (clipId: string, fades: ClipFades, baseline: ClipFades) => void
  automation: {
    projectId: string
    visible: boolean
    selections: AutomationParameterSelection[]
    laneHeightPx: number
    envelopeForSelection: (selection: AutomationParameterSelection) => AutomationEnvelope | undefined
    durationSec: number
    onPreview: (envelope: AutomationEnvelope | undefined) => void
    onCommit: (envelope: AutomationEnvelope | undefined, targetKey: string) => void
    onCancelPreview: (targetKey: string) => void
  }
}

// Above any number of clips a lane can have.
const LIFTED_PAINT_ORDER = 1e6

const TrackLane: Component<TrackLaneProps> = (props) => {
  const appPreferences = useAppPreferences()
  const [insertStartSec, setInsertStartSec] = createSignal(0)

  const contextMenuItems = (): TimelineContextMenuItem[] => {
    const items: TimelineContextMenuItem[] = [
      { kind: 'label', label: props.track.name },
    ]

    if (props.track.kind === 'instrument' && props.onAddMidiClip) {
      items.push({
        kind: 'item',
        label: 'Add MIDI clip',
        onSelect: () => props.onAddMidiClip?.(props.track.id, insertStartSec()),
      })
    }

    if (props.onDuplicateTrack) {
      if (items.length > 1) items.push({ kind: 'separator' })
      items.push({
        kind: 'item',
        label: 'Duplicate track',
        shortcut: 'Ctrl/Cmd + D',
        onSelect: () => props.onDuplicateTrack?.(props.track.id),
      })
    }

    const time = props.timeCommands

    if (time) {
      items.push(
        { kind: 'separator' },
        { kind: 'item', label: 'Cut Time', shortcut: '⇧⌘X', disabled: !time.enabled, onSelect: () => time.run('cut') },
        { kind: 'item', label: 'Copy Time', shortcut: '⇧⌘C', disabled: !time.enabled, onSelect: () => time.run('copy') },
        { kind: 'item', label: 'Paste Time', shortcut: '⇧⌘V', disabled: !time.canPaste, onSelect: () => time.run('paste') },
        { kind: 'item', label: 'Duplicate Time', shortcut: '⇧⌘D', disabled: !time.enabled, onSelect: () => time.run('duplicate') },
        { kind: 'item', label: 'Delete Time', shortcut: '⇧⌘⌫', disabled: !time.enabled, onSelect: () => time.run('delete') },
        { kind: 'item', label: 'Insert Silence', shortcut: '⌘I', disabled: !time.enabled, onSelect: () => time.run('insert-silence') },
      )
    }

    if (props.onDeleteTrack) {
      if (items.length > 1) items.push({ kind: 'separator' })
      const locked = props.recordingTargetLock.holds(props.track.id)

      if (locked) items.push({ kind: 'label', label: RECORDING_TARGET_LOCKED_REASON })
      items.push({
        kind: 'item',
        label: 'Delete track',
        shortcut: '⌫',
        disabled: locked,
        onSelect: () => props.onDeleteTrack?.(props.track.id),
      })
    }

    return items
  }

  const gridIntervals = createMemo(() => props.gridEnabled
    ? selectTimelineGridIntervals(props.pixelsPerSecond, props.bpm, props.gridDenominator, true, props.timeSignature)
    : undefined)

  const rangeForLane = createMemo(() => {
    const range = props.rangeSelection

    if (!range?.trackIds.includes(props.track.id)) return null

    return range
  })

  const collapsedSegments = createMemo(() => {
    if (props.track.channelRole === 'group') return props.groupClipOverview

    return props.track.clips.map((clip) => ({
      startSec: clip.startSec,
      endSec: clip.startSec + clip.duration,
      color: clip.color,
    }))
  })

  // A clip's crossfade with its neighbours: the active ones drawn over the border, and the reach each touching pair allows, found from
  // the clip on either side of it.
  const crossfades = createMemo(() => {
    const sourceDurationSec = (clip: Track['clips'][number]) => clip.sourceDurationSec
    const active = resolveTrackCrossfades(props.track.clips, sourceDurationSec, props.bpm)
    const limits = trackCrossfadeLimits(props.track.clips, sourceDurationSec, props.bpm)

    return {
      active,
      limits,
      outgoingIds: new Set([...active.values()].map((crossfade) => crossfade.outgoingId)),
      incomingByOutgoing: new Map([...limits].map(([incomingId, reach]) => [reach.outgoingId, incomingId])),
      clips: new Map(props.track.clips.map((clip) => [clip.id, clip])),
    }
  })

  const laneEntries = createMemo(() => [
    ...props.track.clips
      .filter((clip) => (props.draggedFrom.get(clip.id) ?? props.track.id) === props.track.id)
      .map((clip) => ({ clip, track: props.track })),
    ...props.draggedAway,
  ])

  // Apart from the entries, so a move of the window hands the clips that stay the same entry and none of them is updated.
  const laneClips = createMemo(() => laneEntries().filter(({ clip }) => isClipWithinRenderRange(clip, props.mounted)))

  const createCrossfade = (clipId: string, side: ClipFadeSide, overshootSec: number) => {
    const { limits, incomingByOutgoing, clips } = crossfades()
    const incomingId = side === 'fadeOut' ? incomingByOutgoing.get(clipId) : clipId
    const reach = incomingId === undefined ? undefined : limits.get(incomingId)
    const incoming = incomingId === undefined ? undefined : clips.get(incomingId)
    const outgoing = reach === undefined ? undefined : clips.get(reach.outgoingId)

    if (!reach || !incoming || !outgoing) return

    // The clip's own fade on the dragged side sets how far the crossfade reaches on the other side of the border.
    const own = side === 'fadeOut'
      ? normalizeClipFades(outgoing.fades, outgoing.duration).fadeOutSec
      : normalizeClipFades(incoming.fades, incoming.duration).fadeInSec

    props.onCommitClipFades(
      incoming.id,
      side === 'fadeOut' ? withCrossfade(incoming, reach, own, overshootSec) : withCrossfade(incoming, reach, overshootSec, own),
      normalizeClipFades(incoming.fades, incoming.duration),
    )
  }

  const clipCrossfade = (clip: Track['clips'][number]): ClipFadeCrossfade => {
    const { active, limits, outgoingIds, incomingByOutgoing } = crossfades()
    const next = incomingByOutgoing.get(clip.id)

    return {
      startsWith: active.has(clip.id),
      endsWith: outgoingIds.has(clip.id),
      reachBeforeSec: limits.get(clip.id)?.maxBeforeSec ?? 0,
      reachAfterSec: next === undefined ? 0 : limits.get(next)?.maxAfterSec ?? 0,
      onCreate: (side, overshootSec) => createCrossfade(clip.id, side, overshootSec),
    }
  }

  const crossfadeLook = (clip: Track['clips'][number]) => {
    const look = clipAppearance(resolveClipColor(clip.color, appPreferences.appearance.themeTokens()), { selected: false, muted: props.track.muted === true })

    return { '--clip-body': look.body, '--clip-content': look.content, '--clip-fade-shade': look.fadeShade }
  }

  const segmentVisualColors = (color: string) => {
    const look = clipAppearance(resolveClipColor(color, appPreferences.appearance.themeTokens()), {
      selected: false,
      muted: props.track.muted === true,
    })

    return { 'background-color': look.body, 'border-color': look.border }
  }

  const laneContainer = () => (
    <div
      data-timeline-track-lane={props.track.id}
      data-frozen-lane={props.track.freeze ? '' : undefined}
      class={["absolute left-0 right-0 bg-timeline-background", { 'overflow-clip': props.draggedAway.length === 0, 'bg-green-500/10': props.isDropTarget?.() }]}
      style={{ top: `${props.layout.topPx}px`, height: `${props.layout.heightPx}px` }}
      onContextMenu={(event) => {
        if (
          !(event.target instanceof Element) ||
          event.target.closest('[data-timeline-clip="1"]')
        ) return
        const timeSec = props.clientXToTime(event.clientX)
        setInsertStartSec(
          props.gridEnabled
            ? quantizeSecToGrid(timeSec, props.bpm, props.gridDenominator, 'round')
            : timeSec,
        )
      }}
    >
      <div class="absolute left-0 right-0 h-px bg-timeline-surface-muted" style={{ top: `${props.layout.clipLaneHeightPx - 1}px` }} />
      <Show when={props.recordingTargetLock.targetId() === props.track.id}>
        <div class="pointer-events-none sticky left-0 z-24 h-0 w-(--timeline-view-width)">
        <span
          title={RECORDING_TARGET_LOCKED_REASON}
          class="absolute right-2 top-1 border border-border bg-timeline-background px-1.5 text-[10px] leading-4 text-muted-foreground"
        >
          {RECORDING_TARGET_LOCKED_BADGE}
          <Show when={props.recordingTargetLock.state() === 'finishing'}> · {RECORDING_TARGET_FINISHING}</Show>
        </span>
        </div>
      </Show>
      <FrozenLaneOverlay track={props.track} bpm={props.bpm} clipLaneHeightPx={props.layout.clipLaneHeightPx} timeToX={props.timeToX} />
      {props.automation.visible && props.layout.automationHeightPx > 0 ? (
        <div
          data-timeline-automation-surface="true"
          data-track-id={props.track.id}
          class="absolute inset-x-0 z-30 pointer-events-auto border-t border-automation/30 bg-timeline-background/95"
          style={{ top: `${props.layout.clipLaneHeightPx}px`, height: `${props.layout.automationHeightPx}px` }}
        >
          <DrawnWindow window={props.drawn} interactive>
          <For each={props.automation.selections}>
            {(selection, index) => (
              <div
                class="absolute inset-x-0 border-b border-automation/20"
                style={{
                  top: `${index() * props.automation.laneHeightPx}px`,
                  height: `${props.automation.laneHeightPx}px`,
                }}
              >
                <AutomationLane
                  projectId={props.automation.projectId}
                  target={createAutomationTarget({ kind: 'track', trackId: props.track.id }, selection.effectInstanceId)}
                  parameterId={selection.parameterId}
                  envelope={props.automation.envelopeForSelection(selection)}
                  durationSec={props.automation.durationSec}
                  bpm={props.bpm}
                  timeSignature={props.timeSignature}
                  pixelsPerSecond={props.pixelsPerSecond}
                  visibleStartSec={props.drawn.startSec}
                  viewportWidthPx={props.drawn.widthPx}
                  heightPx={props.automation.laneHeightPx}
                  onPreview={props.automation.onPreview}
                  onCommit={props.automation.onCommit}
                  onCancelPreview={props.automation.onCancelPreview}
                />
              </div>
            )}
          </For>
          </DrawnWindow>
        </div>
      ) : null}
      {props.track.collapsed ? (
        <For each={collapsedSegments()}>
          {(segment) => (
            <Show when={intersectTimelineRangeWithViewport({
              range: segment,
              visibleStartSec: props.drawn.startSec,
              viewportWidthPx: props.drawn.widthPx,
              pixelsPerSecond: props.pixelsPerSecond,
            })}>
              {(projection) => (
                <div
                  class="absolute top-1 bottom-1 rounded-sm border"
                  style={{
                    left: `${props.drawn.leftPx + projection().leftPx}px`,
                    width: `${projection().widthPx}px`,
                    ...segmentVisualColors(segment.color),
                  }}
                />
              )}
            </Show>
          )}
        </For>
      ) : (
        <For each={laneClips()} keyed={(entry) => entry.clip.id}>
          {(entry, index) => {
            const clip = () => entry().clip
            const lifted = () => props.draggedFrom.has(clip().id)

            return (
            <ClipComponent
              clip={clip()}
              trackId={entry().track.id}
              trackName={entry().track.name}
              isSelected={props.selectedClipIds.has(clip().id)}
              trackMuted={entry().track.muted === true}
              isTabStop={props.clipTabStopId === clip().id}
              rangeOverlap={clipRangeOverlap(clip(), rangeForLane())}
              onPointerDown={props.onClipPointerDown}
              onPointerUp={props.onClipPointerUp}
              onResizeStart={props.onClipResizeStart}
              onDblClick={props.onClipDblClick}
              contextMenu={props.clipContextMenu}
              onRetryMedia={props.onRetryMedia}
              onReplaceMedia={props.onReplaceMedia}
              onRemoveMissingMedia={props.onRemoveMissingMedia}
              unplayableReason={props.unplayableReason(clip().id)}
              resolveAudioSource={props.resolveAudioSource}
              bpm={props.bpm}
              timeSignature={props.timeSignature}
              pixelsPerSecond={props.pixelsPerSecond}
              gridIntervals={gridIntervals()}
              mounted={props.mounted}
              runwayRange={props.runwayRange}
              canvas={props.clipCanvas}
              canvasTopPx={props.laneCanvasTopPx(entry().track.id)}
              topPx={props.laneCanvasTopPx(entry().track.id) - props.canvasTopPx}
              lifted={lifted()}
              paintOrder={index() + (lifted() ? LIFTED_PAINT_ORDER : 0)}
              timeToX={props.timeToX}
              devicePixelRatio={props.devicePixelRatio}
              waveformVisible={props.waveformVisible}
              canEditFades={() => props.canEditClipFades(clip().id)}
              crossfade={clipCrossfade(clip())}
              onCommitFades={props.onCommitClipFades}
            />
            )
          }}
        </For>
      )}
      {!props.track.collapsed && (
        <For each={[...crossfades().active.values()]}>
          {(crossfade) => (
            <Show when={crossfades().clips.get(crossfade.incomingId)}>
              {(incoming) => (
                <div class="contents" style={crossfadeLook(incoming())}>
                  <CrossfadeOverlay
                    crossfade={crossfade}
                    limits={crossfades().limits.get(crossfade.incomingId) ?? { maxBeforeSec: crossfade.beforeSec, maxAfterSec: crossfade.afterSec }}
                    incoming={incoming()}
                    clipHeightPx={props.layout.clipLaneHeightPx - 1}
                    pixelsPerSecond={props.pixelsPerSecond}
                    timeToX={props.timeToX}
                    clientXToTime={props.clientXToTime}
                    canEdit={props.canEditClipFades(incoming().id)}
                    onCommit={props.onCommitClipFades}
                  />
                </div>
              )}
            </Show>
          )}
        </For>
      )}
    </div>
  )

  return (
    <>
      {props.onAddMidiClip || props.onDeleteTrack ? (
        <TimelineContextMenu items={contextMenuItems}>
          {laneContainer()}
        </TimelineContextMenu>
      ) : laneContainer()}
    </>
  )
}

export default TrackLane
