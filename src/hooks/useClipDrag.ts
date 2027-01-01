import { createEffect, onCleanup, type Accessor } from 'solid-js'
import { assertDefined } from '@daw-browser/shared'

import type { convexApi, convexClient } from '~/lib/convex'
import { commitDuplicatedClipDrag, commitMovedClipDrag } from '~/lib/clip-drag-commit'
import { frozenRefusalOf } from '~/lib/freeze/frozen-edit-refusal'
import { framePainter } from '~/lib/frame-loop'
import { frozenMoveRefusal } from '~/lib/freeze/frozen-clip-moves'
import { createClipDragPersistence } from '~/lib/clip-drag-persistence'
import {
  buildClipDragStart,
  buildDuplicateClipCreateItems,
  createDragTrackLookupCache,
  createDuplicatePreviews,
  draftMovesChanged,
  previousMovesFrom,
  readDragPointer,
} from '~/lib/clip-drag-session'
import {
  canPlaceClipOnTrack,
  planDropClearSpans,
  planDuplicatedClipPlacements,
  resolveNonDupClipDragPlacement,
  resolveNonDupTargetTrackId,
  type MultiDragSnapshot,
} from '~/lib/clip-drag-placement'
import type { DropClearing, RangeCommit } from '~/hooks/create-timeline-range-edit'
import { useDrag } from '~/hooks/useDrag'
import { isCopyDragModifier } from '~/lib/runtime'
import type { ClipBuffers } from '~/lib/clip-buffer-cache'
import type { OptimisticGrantScope } from '~/lib/optimistic-grant-scope'
import { buildSharedClipCreateManyOperation, publishSharedTimelineOperation } from '~/lib/shared-timeline-operations-api'
import { createTimelineTrackIndex } from '@daw-browser/timeline-core/track-index'
import { clampNudgeDeltaSec } from '~/lib/timeline-keyboard-navigation'
import { gridStepSec } from '~/lib/timeline-utils'
import { isClickWithoutDrag, type InsertMarker } from '~/lib/insert-marker'
import { timelineTimeAtViewportX } from '~/hooks/useTimelineSelection'
import type { TimelineTrackLayoutRow } from '~/lib/timeline-track-layout'
import type { Track, Clip, TrackId } from '@daw-browser/timeline-core/types'
import type { HistoryEntry } from '~/lib/undo/types'

import type { TimelineSelectionController } from '~/lib/timeline-selection'
import type { TrackEdit } from '~/hooks/useTimelineHistory'

type ClipDragHandlers = {
  onClipPointerDown: (trackId: Track['id'], clipId: string, event: PointerEvent) => void
  // Moves the selected clips one grid step; false when there is no selection to move.
  nudgeSelection: (direction: -1 | 1) => boolean
  isDragging: () => boolean
}

type ClipMove = { clipId: string; trackId: Track['id']; startSec: number }

const isString = (cause: unknown): cause is string => typeof cause === 'string'

type ClipDragOptions = {
  placementTracks: Accessor<Track[]>
  trackLayout: Accessor<TimelineTrackLayoutRow[]>
  resolvedTracks: Accessor<Track[]>
  defaultTrackCreateColor?: () => string | undefined
  insertLocalTrack: (track: Track, index: number) => void
  insertLocalClip: (trackId: Track['id'], clip: Clip) => void
  removeLocalClips: (clipIds: Iterable<string>) => void
  removeLocalTrack: (trackId: Track['id']) => void
  replaceDraftClipMoves: (moves: Array<{ clipId: string; trackId: Track['id']; startSec: number }>) => void
  clearDraftClipMoves: (clipIds: Iterable<string>) => void
  setPreviewClipsByTrack: (previews: Map<TrackId, Clip[]>) => void
  commitClipMoves: (moves: Array<{ clipId: string; trackId: Track['id']; startSec: number }>) => void
  canWriteClip: (clipId: string) => boolean
  canEditClip?: (clipId: string) => boolean
  selection: TimelineSelectionController
  projectId: Accessor<string>
  userId: () => string
  convexClient: typeof convexClient
  convexApi: typeof convexApi
  getScrollElement: () => HTMLDivElement | undefined
  bpm: Accessor<number>
  gridEnabled: Accessor<boolean>
  gridDenominator: Accessor<number>
  pixelsPerSecond: Accessor<number>
  visibleStartSec?: Accessor<number>
  audioBufferCache: ClipBuffers
  // Notify timeline that a set of clip moves has been committed (drop finished)
  onCommitMoves?: (clipIds: string[]) => void
  notify?: (title: string, message: string) => void
  historyPush?: (entry: HistoryEntry, mergeKey?: string, mergeWindowMs?: number) => void
  trackEdit: TrackEdit
  // A drop replaces what it lands on.
  dropClearing: DropClearing
  grantWrite?: (trackId: Track['id'], scope?: OptimisticGrantScope | null) => void
  grantClipWrites?: (clipIds: Iterable<string>, scope?: OptimisticGrantScope | null) => void
  onRangeSelectionPointerDown?: (trackId: Track['id'], event: PointerEvent) => boolean
  // A click on a clip, without a drag, places the insert marker on the clip's track at the click time.
  placeInsertMarker: (marker: InsertMarker) => void
}

export function useClipDrag(options: ClipDragOptions): ClipDragHandlers {
  const {
    placementTracks,
    trackLayout,
    resolvedTracks,
    insertLocalTrack,
    insertLocalClip,
    removeLocalClips,
    removeLocalTrack,
    replaceDraftClipMoves,
    clearDraftClipMoves,
    setPreviewClipsByTrack,
    commitClipMoves,
    canWriteClip,
    canEditClip,
    selection,
    projectId,
    userId,
    convexClient,
    convexApi,
    getScrollElement,
    grantWrite,
    grantClipWrites,
    onRangeSelectionPointerDown,
    placeInsertMarker,
  } = options

  const persistence = createClipDragPersistence({
    projectId,
    userId,
    convexClient,
    convexApi,
    insertLocalTrack,
    removeLocalTrack,
    placementTracks,
    defaultTrackColor: options.defaultTrackCreateColor,
    grantWrite,
  })

  let dragging = false
  // Identity of the active gesture and the project scope it edits. Async
  // continuations compare their captured gesture with this before writing.
  let gesture: { projectId: string; userId: string } | null = null
  let dragDeltaX = 0
  let pressPoint = { x: 0, y: 0 }
  let draggingIds: { trackId: Track['id']; clipId: string } | null = null
  let addedTrackDuringDrag: Track['id'] | null = null
  let prePositions = new Map<string, { clipId: string; trackId: Track['id']; startSec: number }>()
  let multiDragging: MultiDragSnapshot | null = null
  let duplicationActive = false
  let pendingAddedTrack: Promise<Track['id'] | null> | null = null
  let lastDraftMoves: Array<{ clipId: string; trackId: Track['id']; startSec: number }> | null = null
  const dragLookupCache = createDragTrackLookupCache()

  let visiblePlacementTracksCache: {
    placementTracks: Track[]
    trackLayout: TimelineTrackLayoutRow[]
    addedTrackId: Track['id'] | null
    result: Track[]
  } | null = null

  const PREVIEW_PREFIX = '__dup_preview:'
  const getScrollRef = () => getScrollElement()

  const changedMoves = (moves: ClipMove[], previousPositions: Map<string, ClipMove>) => moves.filter(move => {
    const previous = previousPositions.get(move.clipId)

    return !previous || previous.trackId !== move.trackId || Math.abs(previous.startSec - move.startSec) > 1e-9
  })

  const visiblePlacementTracks = () => {
    const tracks = placementTracks()
    const layout = trackLayout()
    const cached = visiblePlacementTracksCache

    if (
      cached &&
      cached.placementTracks === tracks &&
      cached.trackLayout === layout &&
      cached.addedTrackId === addedTrackDuringDrag
    ) {
      return cached.result
    }

    const trackById = new Map(tracks.map((track) => [track.id, track]))

    const visible = layout.map((row) => {
      const track = trackById.get(row.trackId)

      return assertDefined(track, `Timeline layout row references missing track ${row.trackId}`)
    })

    let result = visible

    if (addedTrackDuringDrag) {
      const addedTrack = trackById.get(addedTrackDuringDrag)

      if (addedTrack && !visible.some((track) => track.id === addedTrack.id)) result = [...visible, addedTrack]
    }

    visiblePlacementTracksCache = {
      placementTracks: tracks,
      trackLayout: layout,
      addedTrackId: addedTrackDuringDrag,
      result,
    }

    return result
  }

  const getDraggedTrackKind = (ts: Track[], lookup = createTimelineTrackIndex(ts)) => {
    const ids = multiDragging ? multiDragging.items.map((item) => item.clipId) : draggingIds ? [draggingIds.clipId] : []

    if (ids.length === 0) return 'audio'
    const allMidi = ids.every((id) => !!lookup.clipById.get(id)?.midi)

    return allMidi ? 'instrument' : 'audio'
  }

  // Emptiness is only proven for a track visible in its own, still-current
  // project; a missing track or a switched project is left untouched.
  const cleanupUnusedAddedTrack = (trackId: Track['id'] | null, scope: typeof gesture) => {
    if (!trackId || !scope || scope.projectId !== projectId()) return
    const track = resolvedTracks().find(entry => entry.id === trackId)

    if (!track || track.clips.length > 0) return
    void persistence.deleteEmptyTrack(trackId, scope).catch(() => null)
  }

  // The device panel shows the track under the dragged clip, one frame after the clip got there: building the panel and moving the
  // clip do not fit in one frame together. A pointer move runs before the painters of the same frame, so the first paint only waits.
  let devicePanelWaits = false

  const devicePanel = framePainter(() => {
    if (devicePanelWaits) {
      devicePanelWaits = false

      return true
    }

    const trackId = selection.selectedTrackId()

    if (trackId) selection.setSelectedFXTarget(trackId)

    return false
  })

  const followWithDevicePanel = () => {
    devicePanelWaits = true
    devicePanel.invalidate()
  }

  const resetDragState = () => {
    clearDraftClipMoves(prePositions.keys())
    setPreviewClipsByTrack(new Map<TrackId, Clip[]>())
    cleanupUnusedAddedTrack(addedTrackDuringDrag, gesture)
    gesture = null
    dragging = false
    duplicationActive = false
    multiDragging = null
    addedTrackDuringDrag = null
    pendingAddedTrack = null
    draggingIds = null
    lastDraftMoves = null
    dragLookupCache.clear()
  }

  // Resolves to null when creation fails or the gesture is superseded; a
  // failure cancels the gesture, so callers only need to recheck ownership.
  const createAddedTrack = async (kind: Track['kind']) => {
    const owner = gesture

    try {
      const trackId = await persistence.createTrackForDrag(kind, () => owner === gesture)

      if (owner !== gesture) return null
      addedTrackDuringDrag = trackId

      return trackId
    } catch {
      if (owner === gesture) {
        cancelPointerDrag()
        resetDragState()
      }

      return null
    } finally {
      if (owner === gesture) pendingAddedTrack = null
    }
  }

  // One creation per gesture: a release joins the creation a move started.
  const ensureAddedTrackDuringDrag = async (ts: Track[], lookup = createTimelineTrackIndex(ts)) => {
    if (addedTrackDuringDrag) return addedTrackDuringDrag
    pendingAddedTrack ??= createAddedTrack(getDraggedTrackKind(ts, lookup))

    return await pendingAddedTrack
  }

  const {
    cancelDrag: cancelPointerDrag,
    onPointerDown: beginPointerDrag,
  } = useDrag({
    onDragMove: (_, event) => onPointerDragMove(event),
    onDragEnd: (_, event) => options.trackEdit(onPointerDragEnd(event)),
    onDragCancel: resetDragState,
    dragCursorClass: 'cursor-grabbing',
  })

  createEffect(
    () => [projectId(), userId()],
    () => {
      if (!gesture) return
      cancelPointerDrag()
      resetDragState()
    },
    { defer: true },
  )

  const onClipPointerDown = (trackId: Track['id'], clipId: string, event: PointerEvent) => {
    if (event.button !== 0) return

    if (canEditClip && !canEditClip(clipId)) return
    event.preventDefault()
    event.stopPropagation()
    const currentTracks = visiblePlacementTracks()
    const currentLookup = createTimelineTrackIndex(currentTracks)
    const track = currentLookup.trackById.get(trackId)
    const clip = currentLookup.clipById.get(clipId)

    if (!track || !clip) return

    if (event.shiftKey) {
      if (onRangeSelectionPointerDown?.(trackId, event)) return
      selection.appendClipToSelection({ trackId, clipId })

      return
    }

    const ownsClip = canWriteClip(clipId)

    if (!ownsClip) {
      selection.selectPrimaryClip({ trackId, clipId })

      return
    }

    const uid = userId()

    if (track.lockedBy && track.lockedBy !== uid) {
      return
    }

    const dragStart = buildClipDragStart({
      trackId,
      clipId,
      clip,
      tracks: currentTracks,
      lookup: currentLookup,
      selectedClipIds: selection.selectedClipIds(),
      canWriteClip,
    })

    if (dragStart.preserveSelection && dragStart.prePositions.size !== selection.selectedClipIds().size) {
      selection.setSelectedClipIds(new Set(dragStart.prePositions.keys()))
    }

    // A released gesture can still be awaiting track creation or its commit;
    // tear it down so its continuation cannot write into this gesture.
    if (gesture) {
      cancelPointerDrag()
      resetDragState()
    }

    gesture = { projectId: projectId(), userId: uid }
    dragging = true
    duplicationActive = isCopyDragModifier(event)
    draggingIds = dragStart.draggingIds
    prePositions = dragStart.prePositions
    multiDragging = dragStart.multiDragging
    selection.selectPrimaryClip(
      { trackId, clipId },
      { preserveClipIds: dragStart.preserveSelection },
    )

    const scroll = getScrollRef()

    if (!scroll) {
      resetDragState()

      return
    }

    const rect = scroll.getBoundingClientRect()
    const leftPx = (clip.startSec - (options.visibleStartSec?.() ?? 0)) * options.pixelsPerSecond()
    dragDeltaX = event.clientX - (rect.left + leftPx)
    pressPoint = { x: event.clientX, y: event.clientY }
    beginPointerDrag(event)
  }

  const cancelDuplicationDrag = () => {
    setPreviewClipsByTrack(new Map<TrackId, Clip[]>())
    cancelPointerDrag()
    resetDragState()
  }

  const onPointerDragMove = async (event: PointerEvent) => {
    if (!dragging || !draggingIds) return
    const owner = gesture
    const scroll = getScrollRef()

    if (!scroll) return

    let snapshot = visiblePlacementTracks()

    const { desiredStart, laneIdx } = readDragPointer({
      event,
      scroll,
      dragDeltaX,
      trackLayout: trackLayout(),
      gridEnabled: options.gridEnabled(),
      bpm: options.bpm(),
      gridDenominator: options.gridDenominator(),
      pixelsPerSecond: options.pixelsPerSecond(),
      visibleStartSec: options.visibleStartSec?.(),
    })

    if (duplicationActive && !isCopyDragModifier(event)) {
      cancelDuplicationDrag()

      return
    // If duplicating and the copy key released, cancel
    }

    if (laneIdx >= snapshot.length) {
      if (!addedTrackDuringDrag && !pendingAddedTrack) {
        await ensureAddedTrackDuringDrag(snapshot, dragLookupCache.get(snapshot))

        if (owner !== gesture) return
        snapshot = visiblePlacementTracks()
        dragLookupCache.clear()
      }
    }

    const lookup = dragLookupCache.get(snapshot)
    const targetId = resolveNonDupTargetTrackId(snapshot, laneIdx, addedTrackDuringDrag)

    if (!targetId) {
      if (duplicationActive) setPreviewClipsByTrack(new Map<TrackId, Clip[]>())

      return
    }

    const targetTrack = lookup.trackById.get(targetId)
    const uid = userId()

    if (targetTrack && targetTrack.lockedBy && targetTrack.lockedBy !== uid) {
      if (duplicationActive) setPreviewClipsByTrack(new Map<TrackId, Clip[]>())

      return
    }

    const movingClipId = draggingIds.clipId
    const movingClip = lookup.clipById.get(movingClipId)

    if (targetTrack && movingClip && !canPlaceClipOnTrack(targetTrack, movingClip)) {
      if (duplicationActive) setPreviewClipsByTrack(new Map<TrackId, Clip[]>())

      return
    }

    // Duplication mode: create visual ghost previews (no server calls, originals untouched)
    if (duplicationActive) {
      const placements = planDuplicatedClipPlacements({
        tracks: snapshot,
        lookup,
        draggingIds,
        multiDragging,
        targetTrackId: targetId,
        desiredStart,
        gridEnabled: options.gridEnabled(),
        bpm: options.bpm(),
        gridDenominator: options.gridDenominator(),
      })

      if (!placements) {
        setPreviewClipsByTrack(new Map<TrackId, Clip[]>())

        return
      }

      setPreviewClipsByTrack(createDuplicatePreviews(placements, PREVIEW_PREFIX))
    } else {
      const plannedPlacement = resolveNonDupClipDragPlacement({
        tracks: snapshot,
        lookup,
        draggingIds,
        multiDragging,
        addedTrackDuringDrag,
        userId: uid,
        desiredStart,
        laneIdx,
        overwrite: true,
        gridEnabled: options.gridEnabled(),
        bpm: options.bpm(),
        gridDenominator: options.gridDenominator(),
      })

      if (plannedPlacement.status === 'needs-track' || plannedPlacement.status === 'invalid') {
        clearDraftClipMoves(prePositions.keys())
        lastDraftMoves = null

        return
      }

      if (draftMovesChanged(lastDraftMoves, plannedPlacement.moves)) {
        replaceDraftClipMoves(plannedPlacement.moves)
        lastDraftMoves = plannedPlacement.moves
      }

      if (draggingIds.trackId !== plannedPlacement.targetTrackId) {
        const clipId = draggingIds.clipId
        draggingIds = { trackId: plannedPlacement.targetTrackId, clipId }
        selection.selectPrimaryClip(
          { trackId: plannedPlacement.selection.trackId, clipId: plannedPlacement.selection.clipId },
          { preserveClipIds: plannedPlacement.selection.preserveClipIds, keepEffectsTarget: true },
        )
        followWithDevicePanel()
      }

      return
    }

    if (draggingIds.trackId !== targetId) {
      const clipId = draggingIds.clipId
      draggingIds = { trackId: targetId, clipId }

      if (!duplicationActive) {
        selection.selectPrimaryClip(
          { trackId: targetId, clipId },
          { preserveClipIds: !!multiDragging },
        )
      }
    }
  }

  const onPointerDragEnd = async (event: PointerEvent) => {
    if (!dragging || !draggingIds) {
      resetDragState()

      return
    }

    const owner = gesture
    const activeDraggingIds = draggingIds
    const scroll = getScrollRef()

    if (!scroll) {
      resetDragState()

      return
    }

    if (isClickWithoutDrag(pressPoint, { x: event.clientX, y: event.clientY })) {
      placeInsertMarker({
        sec: Math.max(0, timelineTimeAtViewportX(
          event.clientX - scroll.getBoundingClientRect().left,
          options.pixelsPerSecond(),
          options.visibleStartSec?.() ?? 0,
        )),
        trackIds: [activeDraggingIds.trackId],
      })
    }

    const { desiredStart, laneIdx: initialLaneIdx } = readDragPointer({
      event,
      scroll,
      dragDeltaX,
      trackLayout: trackLayout(),
      gridEnabled: options.gridEnabled(),
      bpm: options.bpm(),
      gridDenominator: options.gridDenominator(),
      pixelsPerSecond: options.pixelsPerSecond(),
      visibleStartSec: options.visibleStartSec?.(),
    })

    let laneIdx = initialLaneIdx

    // If we are in duplication mode, handle commit or cancel here and exit.
    if (duplicationActive) {
      let base = visiblePlacementTracks()

      // If dropping beyond last lane and no track was created during move, create one now
      if (laneIdx >= base.length && !addedTrackDuringDrag) {
        await ensureAddedTrackDuringDrag(placementTracks())

        if (owner !== gesture) return
        base = visiblePlacementTracks()
      }

      let targetId: Track['id'] | undefined

      if (laneIdx >= base.length && addedTrackDuringDrag) {
        targetId = addedTrackDuringDrag
      } else {
        laneIdx = Math.max(0, Math.min(laneIdx, base.length - 1))
        targetId = base[laneIdx]?.id
      }

      if (!targetId) { cancelDuplicationDrag();

 return }

      const lookup = createTimelineTrackIndex(base)
      const targetTrack = lookup.trackById.get(targetId)
      const targetUserId = userId()

      if (targetTrack && targetTrack.lockedBy && targetTrack.lockedBy !== targetUserId) { cancelDuplicationDrag();

 return }

      if (!isCopyDragModifier(event)) { cancelDuplicationDrag();

 return }

      const placements = planDuplicatedClipPlacements({
        tracks: base,
      // If the copy key is not held anymore at drop, treat as cancel
        lookup,
        draggingIds: activeDraggingIds,
        multiDragging,
        targetTrackId: targetId,
        desiredStart,
        gridEnabled: options.gridEnabled(),
        bpm: options.bpm(),
        gridDenominator: options.gridDenominator(),
      })

      if (!placements) { cancelDuplicationDrag();

 return }

      const plan = buildDuplicateClipCreateItems(placements, options.audioBufferCache)

      const rid = projectId()
      const createUserId = userId()

      if (!rid || (!persistence.isLocalProject() && !createUserId)) {
        resetDragState()

        return
      }

      // The released duplication owns its added track from here on, so a
      // superseding gesture's teardown cannot delete it while clips are created.
      const addedTrackId = addedTrackDuringDrag
      addedTrackDuringDrag = null

      try {
        const clearSpans = planDropClearSpans({
          tracks: base,
          drops: placements.map((placement) => ({ trackId: placement.trackId, startSec: placement.startSec, duration: placement.originalClip.duration })),
          movingClipIds: new Set(),
        })

        const cleared = clearSpans.length > 0 ? await options.dropClearing.clear(clearSpans) : undefined
        const basisTempoBpm = options.bpm()

        const created = cleared !== null ? await landOverCleared(cleared ?? null, basisTempoBpm, (historyPush) => commitDuplicatedClipDrag({
          projectId: rid,
          userId: createUserId,
          basisTempoBpm,
          items: plan,
          baseTracks: base,
          addedTrackId,
          placementTracks,
          insertLocalClip,
          removeLocalClips,
          audioBufferCache: options.audioBufferCache.writer,
          canProject: () => projectId() === rid,
          grantClipWrites,
          historyPush,
          createManyCloudClips: async (items, operationId) => {
            const result = await publishSharedTimelineOperation(rid, buildSharedClipCreateManyOperation({ items }, operationId))

            return Array.isArray(result) ? result.map((item) => isString(item) ? item : null) : []
          },
          selection,
        })) : []

        if (!created.some((item) => item.trackId === addedTrackId)) cleanupUnusedAddedTrack(addedTrackId, owner)
      } catch (error) {
        cleanupUnusedAddedTrack(addedTrackId, owner)

        const refusal = error instanceof Error ? frozenRefusalOf(error) : undefined

        if (refusal) options.notify?.('Duplicate refused', refusal)
      }

      if (owner === gesture) resetDragState()

      return
    }

    const currentTracks = visiblePlacementTracks()
    let currentLookup = createTimelineTrackIndex(currentTracks)

    let plannedPlacement = resolveNonDupClipDragPlacement({
      tracks: currentTracks,
      lookup: currentLookup,
      draggingIds,
      multiDragging,
      addedTrackDuringDrag,
      userId: userId(),
      desiredStart,
      laneIdx,
      overwrite: true,
      gridEnabled: options.gridEnabled(),
      bpm: options.bpm(),
      gridDenominator: options.gridDenominator(),
    })

    let finalTracks = currentTracks

    if (plannedPlacement.status === 'needs-track') {
      const newTrackId = await ensureAddedTrackDuringDrag(currentTracks)

      if (owner !== gesture) return

      if (!newTrackId) {
        resetDragState()

        return
      }

      finalTracks = visiblePlacementTracks()
      currentLookup = createTimelineTrackIndex(finalTracks)
      plannedPlacement = resolveNonDupClipDragPlacement({
        tracks: finalTracks,
        lookup: currentLookup,
        draggingIds,
        multiDragging,
        addedTrackDuringDrag,
        userId: userId(),
        desiredStart,
        laneIdx,
        overwrite: true,
        gridEnabled: options.gridEnabled(),
        bpm: options.bpm(),
        gridDenominator: options.gridDenominator(),
      })
    }

    if (plannedPlacement.status !== 'ready') {
      resetDragState()

      return
    }

    const plannedMoves = changedMoves(plannedPlacement.moves, prePositions)

    // A plain selection click must not persist a move or rebuild playback.
    if (plannedMoves.length === 0) {
      resetDragState()

      return
    }

    const frozenRefusal = frozenMoveRefusal(finalTracks, plannedMoves, prePositions)

    if (frozenRefusal) {
      options.notify?.('Move refused', frozenRefusal)
      resetDragState()

      return
    }

    const previousPositions = new Map(prePositions)
    const selectionAfterCommit = plannedPlacement.selection
    const preserveCommittedSelection = plannedPlacement.selection.preserveClipIds ? { preserveClipIds: true } : undefined
    const addedTrackIdForCommit = addedTrackDuringDrag

    if (!persistence.isLocalProject() && !userId()) {
      resetDragState()

      return
    }

    const clearSpans = planDropClearSpans({
      tracks: finalTracks,
      drops: plannedMoves.flatMap((move) => {
        const clip = currentLookup.clipById.get(move.clipId)

        return clip ? [{ trackId: move.trackId, startSec: move.startSec, duration: clip.duration }] : []
      }),
      movingClipIds: new Set(prePositions.keys()),
    })

    // Null is a refused cut; a drop onto free space has nothing to cut and commits at once.
    const cleared = clearSpans.length > 0 ? await options.dropClearing.clear(clearSpans) : undefined

    if (cleared === null || owner !== gesture) {
      if (cleared) await options.dropClearing.restore(cleared)

      if (owner === gesture) resetDragState()

      return
    }

    commitClipMoves(plannedMoves)
    selection.selectPrimaryClip(
      { trackId: selectionAfterCommit.trackId, clipId: selectionAfterCommit.clipId },
      preserveCommittedSelection,
    )

    // The committed move now owns this track; teardown must not delete it.
    if (plannedMoves.some(move => move.trackId === addedTrackIdForCommit)) addedTrackDuringDrag = null
    resetDragState()
    await persistMoves({
      plannedMoves,
      previousPositions,
      selectionAfterCommit,
      trackSnapshotForHistory: finalTracks,
      addedTrackId: addedTrackIdForCommit,
      owner,
      cleared: cleared ?? null,
    })
  }

  // The cut and the clips that landed on it are one undo step. A drop that lands nothing puts back what it cut.
  const landOverCleared = async <T>(cleared: RangeCommit | null, basisTempoBpm: number, land: (historyPush: ClipDragOptions['historyPush']) => Promise<T>): Promise<T> => {
    if (!cleared || cleared.entries.length === 0) return land(options.historyPush)
    const landed: HistoryEntry[] = []

    try {
      const result = await land((entry) => { landed.push(entry) })
      await options.dropClearing.finish(cleared, landed, basisTempoBpm)

      return result
    } catch (error) {
      await options.dropClearing.restore(cleared)
      throw error
    }
  }

  // Moves already applied to the projection: persist them as one history entry, rolling back if the write fails.
  const persistMoves = (input: {
    plannedMoves: ClipMove[]
    previousPositions: Map<string, ClipMove>
    selectionAfterCommit: { trackId: Track['id']; clipId: string; preserveClipIds?: boolean }
    trackSnapshotForHistory: Track[]
    addedTrackId: Track['id'] | null
    owner: typeof gesture
    cleared: RangeCommit | null
  }) => {
    const previousMoves = previousMovesFrom(input.plannedMoves, input.previousPositions)
    // The writes and the undo entry name the same tempo, even if the project tempo moves while they are in flight.
    const basisTempoBpm = options.bpm()
    let moveFailureNotified = false

    const notifyMoveFailure = () => {
      if (moveFailureNotified) return
      moveFailureNotified = true
      options.notify?.("Clip move failed", "Clip move could not be saved.")
    }

    return landOverCleared(input.cleared, basisTempoBpm, (historyPush) => commitMovedClipDrag({
      projectId: projectId(),
      userId: userId(),
      basisTempoBpm,
      plannedMoves: input.plannedMoves,
      previousMoves,
      previousPositions: input.previousPositions,
      selectionAfterCommit: input.selectionAfterCommit,
      addedTrackId: input.addedTrackId,
      trackSnapshotForHistory: input.trackSnapshotForHistory,
      commitClipMoves,
      cleanupUnusedAddedTrack: (trackId) => cleanupUnusedAddedTrack(trackId ?? null, input.owner),
      onCommitMoves: options.onCommitMoves,
      historyPush,
      moveLocalClips: persistence.moveLocalClips,
      moveCloudClip: async (move) => {
        try {
          const applied = await persistence.moveCloudClip(move, basisTempoBpm)

          if (!applied) notifyMoveFailure()

          return applied
        } catch {
          notifyMoveFailure()

          return false
        }
      },
      selection,
    })).catch(() => {
      commitClipMoves(previousMoves)
      notifyMoveFailure()

      if (input.addedTrackId && input.plannedMoves.some((move) => move.trackId === input.addedTrackId)) {
        cleanupUnusedAddedTrack(input.addedTrackId, input.owner)
      }
    })
  }

  // Keyboard counterpart of a pointer drag-move: same placement rules, commit and history entry.
  const nudgeSelection = (direction: -1 | 1) => {
    const anchor = selection.selectedClip()

    if (!anchor || !selection.selectedClipIds().has(anchor.clipId)) return false

    // A pointer gesture owns the selection until it is released.
    if (gesture) return true
    const tracks = visiblePlacementTracks()
    const lookup = createTimelineTrackIndex(tracks)
    const clip = lookup.clipById.get(anchor.clipId)
    const track = lookup.trackById.get(anchor.trackId)
    const laneIdx = lookup.trackIndexById.get(anchor.trackId) ?? -1
    const uid = userId()

    if (!clip || !track || laneIdx < 0 || !canWriteClip(clip.id) || (canEditClip && !canEditClip(clip.id))) return true

    if (track.lockedBy && track.lockedBy !== uid) return true

    if (!persistence.isLocalProject() && !uid) return true

    const dragStart = buildClipDragStart({
      trackId: anchor.trackId,
      clipId: anchor.clipId,
      clip,
      tracks,
      lookup,
      selectedClipIds: selection.selectedClipIds(),
      canWriteClip,
    })

    const deltaSec = clampNudgeDeltaSec(
      Array.from(dragStart.prePositions.values(), (move) => move.startSec),
      direction * gridStepSec(options.bpm(), options.gridDenominator()),
    )

    const placement = resolveNonDupClipDragPlacement({
      tracks,
      lookup,
      draggingIds: dragStart.draggingIds,
      multiDragging: dragStart.multiDragging,
      addedTrackDuringDrag: null,
      userId: uid,
      desiredStart: clip.startSec + deltaSec,
      laneIdx,
      overwrite: false,
      gridEnabled: options.gridEnabled(),
      bpm: options.bpm(),
      gridDenominator: options.gridDenominator(),
    })

    if (placement.status !== 'ready') return true
    const plannedMoves = changedMoves(placement.moves, dragStart.prePositions)

    if (plannedMoves.length === 0) return true
    commitClipMoves(plannedMoves)
    selection.selectPrimaryClip(
      { trackId: placement.selection.trackId, clipId: placement.selection.clipId },
      placement.selection.preserveClipIds ? { preserveClipIds: true } : undefined,
    )
    void options.trackEdit(persistMoves({
      plannedMoves,
      previousPositions: dragStart.prePositions,
      selectionAfterCommit: placement.selection,
      trackSnapshotForHistory: tracks,
      addedTrackId: null,
      owner: gesture,
      cleared: null,
    }))

    return true
  }

  onCleanup(() => {
    resetDragState()
    devicePanel.stop()
  })

  return {
    onClipPointerDown,
    nudgeSelection,
    isDragging: () => dragging,
  }
}
