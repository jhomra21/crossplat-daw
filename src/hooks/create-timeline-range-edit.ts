import { createSignal, type Accessor } from 'solid-js'

import type { ControlActionV1, ControlCommitRequestV1, TrackRefV1 } from '@daw-browser/control'
import { automationTargetKey, isLocalId, type AutomationEnvelope } from '@daw-browser/shared'
import type { Track } from '@daw-browser/timeline-core/types'
import type { ClipBufferWriter } from '~/lib/clip-buffer-cache'
import { buildCreatedClipSelection, createProjectedClips, createProjectedLocalClips, type BatchClipCreateItem } from '~/lib/clip-create'
import type { convexApi, convexClient } from '~/lib/convex'
import { flushMidiProjectWrites } from '~/lib/midi/editor-persistence'
import type { OptimisticGrantScope } from '~/lib/optimistic-grant-scope'
import { createProjectControlClient, isProjectControlError, isProjectControlRevisionConflict } from '~/lib/project-control-client'
import { commitKeyedProjectAction } from '~/lib/project-control-commit'
import { buildSharedClipCreateManyOperation, publishSharedTimelineOperation } from '~/lib/shared-timeline-operations-api'
import { createTimelineAutomationWriteAdapter } from '~/lib/timeline-automation-write-adapter'
import {
  buildAutomationFragment,
  buildSectionClipFragments,
  pasteAutomationFragment,
  planLocatorShift,
  planPasteClearRanges,
  planTimeMove,
  type PasteClearRange,
  type SectionAutomationFragment,
  type TimeChange,
  type TimeCommand,
} from '~/lib/timeline-section-edit'
import { createTimelineSectionClipboard, placeSectionClipboard, type TimelineSectionClipboard } from '~/lib/timeline-section-clipboard'
import type { TimelineSelectionController } from '~/lib/timeline-selection'
import type { RuntimeTrack } from '~/lib/timeline-runtime-types'
import { buildAutomationEnvelopeHistoryEntry, buildControlRangeDeleteHistoryEntry, buildLocatorHistoryEntry } from '~/lib/undo/builders'
import { getTrackHistoryRef } from '~/lib/undo/refs'
import type { HistoryEntry } from '~/lib/undo/types'
import { timelineContentEndSec } from '~/lib/timeline-utils'
import { userFacingError } from '~/lib/user-facing-error'
import { tracked, type TrackEdit } from '~/hooks/useTimelineHistory'

type RangeEditOptions = {
  project: { id: Accessor<string | undefined>; userId: Accessor<string | undefined> }
  timeline: {
    tracks: Accessor<RuntimeTrack[]>
    // The tracks as the timeline lists them, top to bottom.
    displayTrackIds: Accessor<Track['id'][]>
    canWriteTrack: (trackId: Track['id']) => boolean
    bpm: Accessor<number>
    playheadSec: Accessor<number>
    automationEnvelopes: Accessor<AutomationEnvelope[]>
    selection: TimelineSelectionController
  }
  clips: {
    insertLocalClip: Parameters<typeof createProjectedLocalClips>[0]['insertLocalClip']
    removeLocalClips: (clipIds: Iterable<string>) => void
    audioBufferCache: ClipBufferWriter
    grantClipWrites?: (clipIds: Iterable<string>, scope?: OptimisticGrantScope | null) => void
  }
  control: { convexClient: typeof convexClient; convexApi: typeof convexApi }
  getWritableSelectedClipIds: (selectedIds: Set<string>) => Set<string>
  applyAutomationEnvelope: (envelope: AutomationEnvelope | undefined, targetKey: string) => void
  historyPush: (entry: HistoryEntry, mergeKey?: string, mergeWindowMs?: number) => void
  trackEdit: TrackEdit
  refuseFrozenEdit: (title: string) => (error: Error) => undefined
  notify: (title: string, message: string) => void
  refreshLocalTimeline: () => Promise<void>
  // The range commands fall back to these when no time range is selected.
  deleteSelectedClips: () => Promise<void>
  duplicateSelectedClips: () => Promise<void>
  requestDeleteTrack: (trackId: Track['id']) => void
}

const isString = (cause: unknown): cause is string => typeof cause === 'string'

// A clip that touches a span without covering any of it is not under it.
const CLIP_UNDER_EPSILON_SEC = 1e-6

type RangeSelection = NonNullable<ReturnType<TimelineSelectionController['rangeSelection']>>

type RangeEdit = PasteClearRange & {
  action: Extract<ControlActionV1, { kind: 'timeline.range.delete' | 'timeline.range.move' }>
}

// The undo entries of a committed request, one per action, and the way to take the request back.
export type RangeCommit = { entries: Array<Extract<HistoryEntry, { type: 'control-range-delete' }>>; restore: () => Promise<void> }

// What a dropped clip replaces: the spans are cut out of the project first, and brought back if the drop does not land.
export type DropClearing = {
  // Resolves null when the cut was refused; the user has been told why.
  clear: (spans: Array<{ trackId: Track['id']; startSec: number; endSec: number }>) => Promise<RangeCommit | null>
  restore: (cleared: RangeCommit) => Promise<void>
  // The cut and what landed on it become one undo step; a drop that landed nothing puts back what it cut.
  finish: (cleared: RangeCommit, landed: HistoryEntry[], basisTempoBpm: number) => Promise<void>
}

const trackRefs = (trackIds: Track['id'][]) => trackIds.map((id) => ({ source: 'persisted', id }) satisfies TrackRefV1)

export const buildSectionHistoryEntry = (projectId: string, entries: HistoryEntry[], basisTempoBpm?: number): HistoryEntry | null => (
  entries.length > 0 ? { type: 'section-edit', projectId, basisTempoBpm, data: { entries } } : null
)

export const createTimelineRangeEdit = (options: RangeEditOptions) => {
  const { automationEnvelopes, bpm, canWriteTrack, displayTrackIds, playheadSec, selection, tracks } = options.timeline
  const { insertLocalClip, removeLocalClips, audioBufferCache, grantClipWrites } = options.clips
  const { convexClient, convexApi } = options.control
  const { applyAutomationEnvelope, getWritableSelectedClipIds, historyPush, notify, refuseFrozenEdit } = options
  const { deleteSelectedClips, duplicateSelectedClips, refreshLocalTimeline, requestDeleteTrack } = options
  const projectId = options.project.id
  const userId = options.project.userId
  const selectedClipIds = selection.selectedClipIds
  const sectionClipboard = createTimelineSectionClipboard()

  const rangeAutomationFragments = (trackIds: Track['id'][], range: { startSec: number; endSec: number }) => {
    const selectedTrackIds = new Set(trackIds)

    return automationEnvelopes().flatMap((envelope): SectionAutomationFragment[] => {
      if (envelope.target.kind !== 'track' || !selectedTrackIds.has(envelope.target.trackId)) return []
      const fragment = buildAutomationFragment(envelope, range)

      return fragment ? [fragment] : []
    })
  }

  const buildTimelineSectionClipboard = (range: NonNullable<ReturnType<TimelineSelectionController['rangeSelection']>>) => ({
    isTimeSelection: true,
    durationSec: range.endSec - range.startSec,
    trackIds: range.trackIds,
    clips: buildSectionClipFragments({
      tracks: tracks(),
      section: { range, trackIds: range.trackIds },
      bpm: bpm(),
    }),
    automation: rangeAutomationFragments(range.trackIds, range),
  })

  const [hasTimelineClipboard, setHasTimelineClipboard] = createSignal(false)

  const writeTimelineClipboard = (clipboard: TimelineSectionClipboard) => {
    sectionClipboard.write(clipboard)
    setHasTimelineClipboard(true)

    return true
  }

  // Clips copy as a bounding range of their own. Only the selected clips enter the fragments, so neighbours inside the box stay out.
  const buildSelectedClipsClipboard = (clipIds: Set<string>): TimelineSectionClipboard => {
    const selectedTracks = tracks().flatMap((track) => {
      const clips = track.clips.filter((clip) => clipIds.has(clip.id))

      return clips.length > 0 ? [{ ...track, clips }] : []
    })

    const startSec = Math.min(...selectedTracks.flatMap((track) => track.clips.map((clip) => clip.startSec)))
    const endSec = Math.max(...selectedTracks.flatMap((track) => track.clips.map((clip) => clip.startSec + clip.duration)))
    const trackIds = selectedTracks.map((track) => track.id)

    return {
      isTimeSelection: false,
      durationSec: endSec - startSec,
      trackIds,
      clips: buildSectionClipFragments({ tracks: selectedTracks, section: { range: { startSec, endSec }, trackIds }, bpm: bpm() }),
      automation: [],
    }
  }

  const copyTimelineSelection = () => {
    const range = selection.rangeSelection()

    if (range) return writeTimelineClipboard(buildTimelineSectionClipboard(range))
    const clipIds = getWritableSelectedClipIds(selectedClipIds())

    if (clipIds.size === 0) return false

    return writeTimelineClipboard(buildSelectedClipsClipboard(clipIds))
  }

  // 'replace' clears what lies under the pasted clips. 'insert' opens the time for them on every track instead, and moves the locators.
  const pasteTimelineSectionAt = tracked(options.trackEdit, async (clipboard: TimelineSectionClipboard | null, destinationStartSec: number, room: 'replace' | 'insert' = 'replace') => {
    const rid = projectId()

    if (!clipboard || !rid) return
    const insertion: TimeChange = { kind: 'insert', atSec: destinationStartSec, lengthSec: clipboard.durationSec }

    // What is made room for is cleared or opened first, and brought back if the clips are refused.
    const cleared = room === 'insert' ? await moveTime(insertion) : await clearUnderPaste(clipboard, destinationStartSec)

    if (!cleared) return

    const restoreCleared = () => restoreClearedRanges(cleared, 'Paste refused')

    const historyEntries: HistoryEntry[] = [...cleared.entries]

    const pending: BatchClipCreateItem[] = clipboard.clips.map((fragment) => ({
      trackId: fragment.targetTrackId,
      freezeSourceClipKey: fragment.freezeSourceClipKey,
      buffer: fragment.buffer,
      clip: {
        ...fragment.clip,
        startSec: destinationStartSec + fragment.startOffsetSec,
      },
    }))

    const tsSnapshot = tracks()
    const uid = userId()
    // The clips, the automation and the undo entry of one paste name the same tempo.
    const basisTempoBpm = bpm()

    // Resolves undefined when a frozen track refused the clips.
    const createPasted = async () => {
      if (isLocalId('project', rid)) {
        return createProjectedLocalClips({
          projectId: rid,
          items: pending,
          insertLocalClip,
          removeLocalClips,
          audioBufferCache,
          canProject: () => projectId() === rid,
        }).catch(refuseFrozenEdit('Paste refused'))
      }

      if (!uid) return []

      return createProjectedClips({
        projectId: rid,
        items: pending,
        basisTempoBpm,
        createMany: async (items, operationId) => {
          const result = await publishSharedTimelineOperation(rid, buildSharedClipCreateManyOperation({
            items,
          }, operationId))

          return Array.isArray(result) ? result.map((item) => isString(item) ? item : null) : []
        },
        insertLocalClip,
        audioBufferCache,
        grantClipWrites,
        grantScope: { projectId: rid, userId: uid },
      }).catch(refuseFrozenEdit('Paste refused'))
    }

    const created = await createPasted().catch(async (error) => {
      await restoreCleared()
      throw error
    })

    if (!created) {
      await restoreCleared()

      return
    }

    for (const item of created) {
      const trackRef = getTrackHistoryRef(tsSnapshot.find((entry) => entry.id === item.trackId))
      historyEntries.push({
        type: 'clip-create',
        projectId: rid,
        data: {
          trackRef,
          clip: {
            clipRef: String(item.clip.historyRef ?? item.clipId),
            currentId: item.clipId,
            ...item.clip,
          },
        },
      })
    }

    // The clips took time to create; the envelopes read now are at the tempo of now, so the points the paste leaves alone are not converted.
    const automationBasisTempoBpm = bpm()
    const automationWriter = createTimelineAutomationWriteAdapter({ projectId: rid, userId: uid, basisTempoBpm: automationBasisTempoBpm })
    const envelopesByTargetKey = new Map(automationEnvelopes().map((envelope) => [envelope.targetKey, envelope]))
    const updatedAt = Date.now()

    for (const fragment of clipboard.automation) {
      const existing = envelopesByTargetKey.get(automationTargetKey({ kind: 'track', trackId: fragment.targetTrackId }, fragment.parameterId))

      const next = pasteAutomationFragment({
        envelope: existing,
        fragment,
        projectId: rid,
        destinationStartSec,
        updatedAt,
        retempo: { fromBpm: basisTempoBpm, toBpm: automationBasisTempoBpm },
        replaceSpan: room !== 'insert',
      })

      // Device lanes of a frozen track refuse; its clips are already pasted and its volume lane passes.
      if (await automationWriter.setEnvelope(next).catch(refuseFrozenEdit('Automation paste refused'))) {
        historyEntries.push(buildAutomationEnvelopeHistoryEntry({ projectId: rid, before: existing ?? null, after: next, basisTempoBpm: automationBasisTempoBpm }))
        applyAutomationEnvelope(next, next.targetKey)
      }
    }

    if (room === 'insert') historyEntries.push(...await shiftLocators(insertion))
    const historyEntry = buildSectionHistoryEntry(rid, historyEntries, basisTempoBpm)

    if (historyEntry) historyPush(historyEntry)

    // What was pasted is what is selected: the span of a time selection, the clips of whole clips.
    if (clipboard.isTimeSelection) {
      selection.selectTimeRange({
        startSec: destinationStartSec,
        endSec: destinationStartSec + clipboard.durationSec,
        trackIds: clipboard.trackIds,
        primaryTrackId: clipboard.trackIds[0] ?? null,
      })

      return
    }

    const pasted = buildCreatedClipSelection(created)

    if (pasted) selection.selectClipGroup(pasted)
  })

  const duplicateTimelineSelection = async () => {
    const range = selection.rangeSelection()

    if (!range) {
      await duplicateSelectedClips()

      return
    }

    await pasteTimelineSectionAt(buildTimelineSectionClipboard(range), range.endSec)
  }

  // Copies what the range covers to destinationStartSec without touching the clipboard.
  const copyTimelineRange = (range: RangeSelection, destinationStartSec: number) => (
    pasteTimelineSectionAt(buildTimelineSectionClipboard(range), destinationStartSec)
  )

  // Like Live, a paste lands on the track of the insert marker, or the top track of the time selection, and at its time.
  const pasteDestinationTrackId = (range: RangeSelection | null) => {
    const shown = new Set(displayTrackIds())

    if (range) return displayTrackIds().find((trackId) => range.trackIds.includes(trackId))

    return [selection.selectedTrackId(), selection.insertMarker().trackIds[0]].find((trackId) => trackId !== undefined && shown.has(trackId))
  }

  const pasteTimelineSelection = () => {
    const clipboard = sectionClipboard.read()

    if (!clipboard || !projectId()) return false
    const range = selection.rangeSelection()
    const destinationTrackId = pasteDestinationTrackId(range)

    const placed = destinationTrackId
      ? placeSectionClipboard({ clipboard, tracks: tracks(), displayTrackIds: displayTrackIds(), destinationTrackId, canWriteTrack })
      : { clipboard }

    if ('refusal' in placed) notify('Paste refused', placed.refusal)
    else void pasteTimelineSectionAt(placed.clipboard, range?.startSec ?? playheadSec())

    return true
  }

  // A control commit rewrites the stored clips beside the timeline, so a local timeline reads them again.
  const reloadAfterControl = async () => {
    const rid = projectId()

    if (rid && isLocalId('project', rid)) await refreshLocalTimeline()
  }

  // Resolves null when the edits could not be committed; the user has been told why. A preview that changes nothing commits nothing and resolves no entries.
  const commitRangeEdits = async (edits: RangeEdit[], failure: { title: string; message: string }): Promise<RangeCommit | null> => {
    const rid = projectId()
    const uid = userId()

    if (!rid || (!isLocalId('project', rid) && !uid)) return null
    await flushMidiProjectWrites(rid)
    const control = createProjectControlClient({ projectId: rid, userId: uid, convexClient, convexApi })
    const snapshotTracks = tracks()

    const runCommit = async (): Promise<RangeCommit['entries']> => {
      const snapshot = await control.snapshotV2()

      const request = {
        version: 'v1' as const,
        projectId: rid,
        expectedRevision: snapshot.project.revision,
        actions: edits.map((edit) => edit.action),
      }

      const preview = await control.previewV1(request)

      if (!preview.applied) return []
      const approval = preview.approval?.required ? await control.requestApprovalV1(request) : undefined

      const commitRequest: ControlCommitRequestV1 = {
        ...request,
        idempotencyKey: crypto.randomUUID(),
        approvalToken: approval?.approvalToken,
      }

      let commit

      try {
        commit = await control.commitV1(commitRequest)
      } catch (error) {
        if (isProjectControlError(error)) throw error
        commit = await control.commitV1(commitRequest)
      }

      // A move is recovered through the range-delete recovery, which restores whatever the patch changed.
      return edits.map((edit, actionIndex) => {
        const recovery = commit.recoveries.find((entry) => entry.actionIndex === actionIndex && entry.kind === 'timeline.range.delete')

        if (!recovery) throw new Error('Range edit did not return a recovery descriptor.')

        return buildControlRangeDeleteHistoryEntry({
          projectId: rid,
          tracks: snapshotTracks,
          trackIds: edit.trackIds,
          startSec: edit.startSec,
          endSec: edit.endSec,
          moveToStartSec: edit.action.kind === 'timeline.range.move' ? edit.action.toStartSec : undefined,
          recoveryId: recovery.id,
          basisTempoBpm: snapshot.project.tempoBpm,
        })
      })
    }

    const commitOnce = async () => {
      try {
        return await runCommit()
      } catch (error) {
        if (!isProjectControlRevisionConflict(error)) {
          notify(failure.title, userFacingError(error, failure.message))

          return null
        }

        try {
          return await runCommit()
        } catch (retryError) {
          notify(failure.title, userFacingError(retryError, failure.message))

          return null
        }
      }
    }

    const entries = await commitOnce()

    if (!entries) return null

    // Latest first, so each restore finds the project as its own commit left it.
    const restore = async () => {
      for (const entry of entries.toReversed()) {
        const restoreOnce = async () => {
          const snapshot = await control.snapshotV2()

          await control.commitV1({
            version: 'v1',
            projectId: rid,
            expectedRevision: snapshot.project.revision,
            idempotencyKey: crypto.randomUUID(),
            actions: [{ kind: 'recovery.restore', recovery: { id: entry.data.recoveryId } }],
          })
        }

        try {
          await restoreOnce()
        } catch (error) {
          if (!isProjectControlRevisionConflict(error)) throw error
          await restoreOnce()
        }
      }

      await reloadAfterControl()
    }

    return { entries, restore }
  }

  // Resolves false when the edit could not be committed.
  const commitRangeAction = tracked(options.trackEdit, async (range: RangeSelection, action: RangeEdit['action'], failure: { title: string; message: string }) => {
    const committed = await commitRangeEdits([{ trackIds: range.trackIds, startSec: range.startSec, endSec: range.endSec, action }], failure)

    if (!committed) return false

    // The undo step exists before the reload, so a key pressed as soon as the edit shows still undoes it.
    for (const entry of committed.entries) historyPush(entry)
    await reloadAfterControl()

    return true
  })

  // Cuts the ranges out of the project. Nothing to cut commits nothing.
  const clearRanges = async (ranges: PasteClearRange[], failure: { title: string; message: string }): Promise<RangeCommit | null> => {
    if (ranges.length === 0) return { entries: [], restore: async () => {} }

    const committed = await commitRangeEdits(
      ranges.map((range) => ({ ...range, action: { kind: 'timeline.range.delete', tracks: trackRefs(range.trackIds), startSec: range.startSec, endSec: range.endSec } })),
      failure,
    )

    if (committed) await reloadAfterControl()

    return committed
  }

  // A restore that fails leaves the cut in place with an undo step that brings it back.
  const restoreClearedRanges = async (cleared: RangeCommit, title: string) => {
    try {
      await cleared.restore()
    } catch (error) {
      notify(title, userFacingError(error, 'The clips that were cleared could not be restored. Undo brings them back.'))
      // The project that was cut: another one may be open by now.
      const rid = cleared.entries[0]?.projectId
      const entry = rid ? buildSectionHistoryEntry(rid, cleared.entries) : null

      if (entry) historyPush(entry)
    }
  }

  const clearUnderPaste = (clipboard: TimelineSectionClipboard, destinationStartSec: number) => {
    const clipsByTrackId = new Map(tracks().map((track) => [track.id, track.clips]))

    const ranges = planPasteClearRanges(clipboard, destinationStartSec).flatMap((range): PasteClearRange[] => {
      const trackIds = range.trackIds.filter((trackId) => clipsByTrackId.get(trackId)?.some((clip) => (
        clip.startSec < range.endSec - CLIP_UNDER_EPSILON_SEC && clip.startSec + clip.duration > range.startSec + CLIP_UNDER_EPSILON_SEC
      )))

      return trackIds.length === 0 ? [] : [{ ...range, trackIds }]
    })

    return clearRanges(ranges, { title: 'Paste refused', message: 'The clips under the paste could not be replaced.' })
  }

  const dropClearing: DropClearing = {
    clear: (spans) => clearRanges(
      spans.map((span) => ({ trackIds: [span.trackId], startSec: span.startSec, endSec: span.endSec })),
      { title: 'Move refused', message: 'The clips under the dropped clips could not be replaced.' },
    ),
    restore: (cleared) => restoreClearedRanges(cleared, 'Move refused'),
    finish: async (cleared, landed, basisTempoBpm) => {
      const rid = cleared.entries[0]?.projectId
      const entry = rid && landed.length > 0 ? buildSectionHistoryEntry(rid, [...cleared.entries, ...landed], basisTempoBpm) : null

      if (entry) historyPush(entry)
      else await restoreClearedRanges(cleared, 'Move refused')
    },
  }

  const trackIdsOfProject = () => tracks().map((track) => track.id)

  // Where the arrangement ends: the last clip end or automation point.
  const contentEndSec = () => Math.max(
    timelineContentEndSec(tracks()),
    ...automationEnvelopes().flatMap((envelope) => envelope.points.map((point) => point.timeSec)),
  )

  // Opens or closes time on every track with one range move. Resolves null when the move was refused; the user has been told why.
  const moveTime = async (change: TimeChange): Promise<RangeCommit | null> => {
    const move = planTimeMove(change, contentEndSec())

    if (!move) return { entries: [], restore: async () => {} }
    const trackIds = trackIdsOfProject()

    const committed = await commitRangeEdits(
      [{ trackIds, startSec: move.startSec, endSec: move.endSec, action: { kind: 'timeline.range.move', tracks: trackRefs(trackIds), ...move } }],
      { title: 'Time edit failed', message: 'The time could not be changed on every track.' },
    )

    if (committed) await reloadAfterControl()

    return committed
  }

  // The locators follow the time. Each one is its own keyed commit with its own undo entry, so the edit's one history step carries all of them.
  const shiftLocators = async (change: TimeChange): Promise<HistoryEntry[]> => {
    const rid = projectId()
    const uid = userId()

    if (!rid || (!isLocalId('project', rid) && !uid)) return []
    const control = createProjectControlClient({ projectId: rid, userId: uid, convexClient, convexApi })
    const entries: HistoryEntry[] = []

    try {
      for (const { before, after } of planLocatorShift((await control.snapshotV2()).locators, change)) {
        const { committed } = await commitKeyedProjectAction(control, rid, (fresh) => {
          if (!fresh.locators.some((locator) => locator.id === before.id)) return undefined

          return after ? { kind: 'locator.update', locator: after } : { kind: 'locator.remove', locatorId: before.id }
        })

        if (committed) entries.push(buildLocatorHistoryEntry({ projectId: rid, before, after }))
      }
    } catch (error) {
      notify('Locators', userFacingError(error, 'The locators could not follow the time.'))
    }

    return entries
  }

  // Resolves false when the time could not be changed.
  const rippleTime = async (change: TimeChange) => {
    const rid = projectId()
    const moved = await moveTime(change)

    if (!moved || !rid) return false
    const entry = buildSectionHistoryEntry(rid, [...moved.entries, ...await shiftLocators(change)], bpm())

    if (entry) historyPush(entry)

    return true
  }

  // The time commands act on every track, whichever tracks the time selection lists.
  const buildAllTracksClipboard = (range: RangeSelection) => buildTimelineSectionClipboard({ ...range, trackIds: trackIdsOfProject() })

  // A second time command while one runs would be built from the project before the first landed.
  let timeCommandRunning = false

  // Resolves false when the command does not apply: no time selection, or nothing to paste.
  const runTimeCommand = (command: TimeCommand) => {
    const range = selection.rangeSelection()
    const clipboard = sectionClipboard.read()

    if (command === 'paste' ? !clipboard || !projectId() : !range) return false

    if (timeCommandRunning) return true
    timeCommandRunning = true

    const run = async () => {
      if (command === 'paste') {
        await pasteTimelineSectionAt(clipboard, range?.startSec ?? playheadSec(), 'insert')

        return
      }

      if (!range) return

      if (command === 'insert-silence') {
        await rippleTime({ kind: 'insert', atSec: range.startSec, lengthSec: range.endSec - range.startSec })
      } else if (command === 'copy') {
        writeTimelineClipboard(buildAllTracksClipboard(range))
      } else if (command === 'duplicate') {
        await pasteTimelineSectionAt(buildAllTracksClipboard(range), range.endSec, 'insert')
      } else {
        const cutClipboard = buildAllTracksClipboard(range)

        if (!await rippleTime({ kind: 'delete', startSec: range.startSec, endSec: range.endSec })) return
        selection.clearTimeRange()

        if (command === 'cut') writeTimelineClipboard(cutClipboard)
      }
    }

    options.trackEdit(run()).catch((error) => notify('Time edit failed', userFacingError(error, 'The time command could not be completed.'))).finally(() => {
      timeCommandRunning = false
    })

    return true
  }

  const deleteRange = (range: RangeSelection) => commitRangeAction(
    range,
    { kind: 'timeline.range.delete', tracks: trackRefs(range.trackIds), startSec: range.startSec, endSec: range.endSec },
    { title: 'Section delete failed', message: 'This selected range could not be deleted.' },
  )

  // Moves what the range covers to toStartSec and selects the range there. A refused move leaves the selection where it was.
  const moveRange = async (range: RangeSelection, toStartSec: number) => {
    const rid = projectId()

    const moved = await commitRangeAction(
      range,
      { kind: 'timeline.range.move', tracks: trackRefs(range.trackIds), startSec: range.startSec, endSec: range.endSec, toStartSec },
      { title: 'Section move failed', message: 'This selected range could not be moved.' },
    )

    if (moved && projectId() === rid) selection.selectTimeRange({ ...range, startSec: toStartSec, endSec: toStartSec + range.endSec - range.startSec })

    return moved
  }

  const deleteTimelineSelection = async () => {
    const range = selection.rangeSelection()

    if (range) {
      await deleteRange(range)

      return
    }

    if (selectedClipIds().size > 0) {
      await deleteSelectedClips()

      return
    }

    const trackId = selection.selectedTrackId()

    if (trackId) requestDeleteTrack(trackId)
  }

  // A second cut while one is still deleting would copy the half-cut range over the clipboard.
  let cutting = false

  // A range is copied only once its delete went through, so a refused cut leaves the clipboard as it was.
  const cutTimelineSelection = () => {
    const range = selection.rangeSelection()
    const clipIds = getWritableSelectedClipIds(selectedClipIds())

    if (!range && clipIds.size === 0) return false

    if (cutting) return true
    cutting = true

    const cut = async () => {
      if (range) {
        const clipboard = buildTimelineSectionClipboard(range)

        if (await deleteRange(range)) writeTimelineClipboard(clipboard)

        return
      }

      writeTimelineClipboard(buildSelectedClipsClipboard(clipIds))
      await deleteSelectedClips()
    }

    void cut().finally(() => {
      cutting = false
    })

    return true
  }

  return {
    cutTimelineSelection,
    copyTimelineSelection,
    pasteTimelineSelection,
    duplicateTimelineSelection,
    deleteTimelineSelection,
    runTimeCommand,
    moveTimelineRange: moveRange,
    copyTimelineRange,
    hasTimelineClipboard,
    dropClearing,
  }
}
