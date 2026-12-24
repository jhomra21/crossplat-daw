import type { FunctionReturnType } from 'convex/server'
import type { Accessor, Setter } from 'solid-js'

import { buildClipCreateSnapshot, buildCreatedClipSelection, createProjectedClips, createProjectedLocalClips, pushClipCreateHistory, type BatchClipCreateItem } from '~/lib/clip-create'
import type { ClipBuffers } from '~/lib/clip-buffer-cache'
import { getTrackDeleteConflictMessage } from '~/lib/delete-conflict-messages'
import { collectTrackDescendantIds, isLocalId, type AutomationEnvelope } from '@daw-browser/shared'
import type { OptimisticGrantScope } from '~/lib/optimistic-grant-scope'
import { buildSharedClipCreateManyOperation, publishSharedTimelineOperation } from '~/lib/shared-timeline-operations-api'
import { isClipCompatibleWithTrack } from '@daw-browser/timeline-core/track-routing'
import { loadTrackEffectSnapshot } from '~/lib/track-state-snapshot'
import { buildTrackDeleteMutationInput } from '~/lib/track-mutation-args'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { commitTimelineSplit } from '~/lib/timeline-split-commit'
import { planMidiConsolidate } from '~/lib/timeline-consolidate'
import { commitTimelineConsolidate } from '~/lib/timeline-consolidate-commit'
import { createSplitGate, planTimelineSplit, timelineSplitTarget, type PlannedClipSplit, type SplitTarget } from '~/lib/timeline-split'
import { createTimelineClipWriteAdapter } from '~/lib/timeline-clip-write-adapter'
import { buildSectionHistoryEntry, createTimelineRangeEdit, type DropClearing } from './create-timeline-range-edit'
import { flushMidiProjectWrites } from '~/lib/midi/editor-persistence'
import { frozenRefusalOf } from '~/lib/freeze/frozen-edit-refusal'
import { consolidateRefusals } from '@daw-browser/timeline-core/consolidate-midi'
import { splitRefusals } from '@daw-browser/timeline-core/split-clip'
import { trackFreezeClipKey } from '@daw-browser/timeline-core/track-freeze'
import { calcNonOverlapStart, calcNonOverlapStartGridAligned } from '~/lib/timeline-utils'
import { buildClipDeleteHistoryEntry, buildTrackDeleteHistoryEntry } from '~/lib/undo/builders'
import { RECORDING_TARGET_LOCKED_BADGE, type RecordingTargetLock } from '~/lib/track-recording-target'
import { getTrackHistoryRef } from '~/lib/undo/refs'
import type { HistoryEntry } from '~/lib/undo/types'
import type { Clip, ExternalSidechainRoute, SelectedClip, TimeSignature, Track } from '@daw-browser/timeline-core/types'
import type { RuntimeClip, RuntimeTrack } from '~/lib/timeline-runtime-types'
import type { convexApi, convexClient } from '~/lib/convex'

import type { TimelineSelectionController } from '~/lib/timeline-selection'
import type { TimeCommand } from '~/lib/timeline-section-edit'
import { createInsertMidiClipAction } from './create-insert-midi-clip'
import { tracked, type TrackEdit } from '~/hooks/useTimelineHistory'

type ConvexClientType = typeof convexClient

type ConvexApiType = typeof convexApi

type TrackDeleteResult = FunctionReturnType<ConvexApiType['tracks']['remove']>

const isString = (cause: unknown): cause is string => typeof cause === 'string'

type TimelineClipActionsOptions = {
  tracks: Accessor<RuntimeTrack[]>
  displayTrackIds: Accessor<Track['id'][]>
  insertLocalClip: (trackId: Track['id'], clip: RuntimeClip) => void
  removeLocalClips: (clipIds: Iterable<string>) => void
  commitClipTiming: (clipId: string, patch: { startSec: number; duration: number; leftPadSec?: number; bufferOffsetSec?: number; midiOffsetBeats?: number; fades?: Clip['fades'] }) => void
  commitClipAudioWarp: (clipId: string, audioWarp: Clip['audioWarp']) => void
  removeLocalTrack: (trackId: Track['id']) => void
  canWriteClip: (clipId: string) => boolean
  canWriteTrack: (trackId: string) => boolean
  canEditClip?: (clipId: string) => boolean
  selection: TimelineSelectionController
  setPendingDeleteTrackId: Setter<Track['id'] | null>
  setConfirmOpen: Setter<boolean>
  projectId: Accessor<string | undefined>
  userId: Accessor<string | undefined>
  convexClient: ConvexClientType
  convexApi: ConvexApiType
  audioBufferCache: ClipBuffers
  bpm: Accessor<number>
  timeSignature: Accessor<TimeSignature>
  playheadSec: Accessor<number>
  gridEnabled: Accessor<boolean>
  gridDenominator: Accessor<number>
  historyPush: (entry: HistoryEntry, mergeKey?: string, mergeWindowMs?: number) => void
  trackEdit: TrackEdit
  automationEnvelopes: Accessor<AutomationEnvelope[]>
  sidechainRoutes: Accessor<ExternalSidechainRoute[]>
  applyAutomationEnvelope: (envelope: AutomationEnvelope | undefined, targetKey: string) => void
  grantClipWrites?: (clipIds: Iterable<string>, scope?: OptimisticGrantScope | null) => void
  recordingTargetLock?: RecordingTargetLock
  refreshLocalTimeline: () => Promise<void>
  notify: (title: string, message: string) => void
}

type TimelineClipActionsHandlers = {
  onClipPointerUp: (trackId: Track['id'], clipId: string, event: PointerEvent) => void
  deleteSelectedClips: () => Promise<void>
  duplicateSelectedClips: () => Promise<void>
  duplicateTimelineSelection: () => Promise<void>
  splitTimelineSelection: () => Promise<void>
  consolidateTimelineSelection: () => Promise<void>
  consolidateCommand: () => { enabled: boolean; reason: string | undefined; run: () => void }
  insertMidiClip: () => Promise<void>
  splitClipAtInsertMarker: (clipId: string) => Promise<void>
  canSplitTimelineSelection: () => boolean
  canSplitClipAtInsertMarker: (clipId: string) => boolean
  deleteTimelineSelection: () => Promise<void>
  moveTimelineRange: (range: NonNullable<ReturnType<TimelineSelectionController['rangeSelection']>>, toStartSec: number) => Promise<boolean>
  copyTimelineRange: (range: NonNullable<ReturnType<TimelineSelectionController['rangeSelection']>>, toStartSec: number) => Promise<void>
  runTimeCommand: (command: TimeCommand) => boolean
  cutTimelineSelection: () => boolean
  copyTimelineSelection: () => boolean
  pasteTimelineSelection: () => boolean
  performDeleteTrack: (trackId: Track['id']) => Promise<void>
  requestDeleteTrack: (trackId: Track['id']) => void
  hasWritableSelectedClips: () => boolean
  hasWritableClips: () => boolean
  selectAllTimelineClips: () => void
  hasTimelineClipboard: Accessor<boolean>
  dropClearing: DropClearing
}

export function useTimelineClipActions(options: TimelineClipActionsOptions): TimelineClipActionsHandlers {
  const {
    tracks,
    displayTrackIds,
    insertLocalClip,
    removeLocalClips,
    removeLocalTrack,
    commitClipTiming,
    canWriteClip,
    canWriteTrack,
    canEditClip,
    selection,
    setPendingDeleteTrackId,
    setConfirmOpen,
    projectId,
    userId,
    convexClient,
    convexApi,
    audioBufferCache,
    bpm,
    timeSignature,
    playheadSec,
    gridEnabled,
    gridDenominator,
    historyPush,
    trackEdit,
    automationEnvelopes,
    sidechainRoutes,
    applyAutomationEnvelope,
    grantClipWrites,
    recordingTargetLock,
    refreshLocalTimeline,
    notify,
  } = options

  const insertMidiClip = tracked(trackEdit, createInsertMidiClipAction({
    project: { id: projectId, userId },
    timeline: { tracks, bpm, timeSignature, selection, canWriteTrack },
    clips: {
      insertLocalClip,
      removeLocalClips,
      audioBufferCache: audioBufferCache.writer,
      grantClipWrites,
    },
    historyPush,
    notify,
  }))

  // A refused write is told to the user; any other failure stays an error. A server refusal reaches the client inside the
  // HTTP error text, so it is found by its message. An AggregateError means a refused edit could not be fully taken back.
  const refuseEdit = (title: string, refusals: Record<string, string> = {}) => (error: Error): undefined => {
    const message = error instanceof AggregateError
      ? undefined
      : Object.values(refusals).find((refusal) => error.message.includes(refusal)) ?? frozenRefusalOf(error)

    if (!message) throw error
    notify(title, message)
  }

  const onClipPointerUp = (trackId: Track['id'], clipId: string, event: PointerEvent) => {
    event.stopPropagation()

    if (event.shiftKey && selection.rangeSelection()) return

    if (!event.shiftKey) {
      selection.selectPrimaryClip({ trackId, clipId })

      return
    }

    selection.appendClipToSelection({ trackId, clipId })
  }

  const getWritableSelectedClipIds = (selectedIds: Set<string>) => new Set(
    Array.from(selectedIds).filter((clipId) => canWriteClip(clipId) && (!canEditClip || canEditClip(clipId))),
  )

  const selectedClipIds = selection.selectedClipIds

  const showTrackDeleteFailure = (result: TrackDeleteResult | null) => {
    if (result?.status === 'conflict') {
      notify('Track delete blocked', getTrackDeleteConflictMessage(result.reason))

      return
    }

    notify('Track delete failed', 'This track could not be deleted.')
  }

  const collectTrackDeleteIds = (snapshot: readonly RuntimeTrack[], trackId: Track['id']) => {
    const deletedTrackIds = collectTrackDescendantIds(snapshot, trackId)
    deletedTrackIds.add(trackId)

    return deletedTrackIds
  }

  const deleteSelectedClips = tracked(trackEdit, async () => {
    const selectedIds = selectedClipIds()

    if (selectedIds.size === 0) return
    const writableSelectedIds = getWritableSelectedClipIds(selectedIds)

    if (writableSelectedIds.size === 0) return

    const rid = projectId()
    const uid = userId()

    if (!rid || (!isLocalId('project', rid) && !uid)) return
    await flushMidiProjectWrites(rid)
    const snapshot = tracks()

    const reconcileSelectionAfterDelete = (removedIds: Set<string>) => {
      const remainingSelectedIds = new Set(Array.from(selectedIds).filter((clipId) => !removedIds.has(clipId)))

      const nextPrimary: SelectedClip = (() => {
        if (remainingSelectedIds.size === 0) return null

        for (const track of snapshot) {
          const clip = track.clips.find((entry) => remainingSelectedIds.has(entry.id))

          if (clip) return { trackId: track.id, clipId: clip.id }
        }

        return null
      })()

      selection.setSelectedClip(nextPrimary)
      selection.setSelectedClipIds(remainingSelectedIds)

      if (nextPrimary) {
        selection.setSelectedTrackId(nextPrimary.trackId)
        selection.setSelectedFXTarget(nextPrimary.trackId)
      }
    }

    const deletion = await createTimelineClipWriteAdapter({ projectId: rid, userId: uid }).deleteClips(Array.from(writableSelectedIds))
    const removedIds = deletion.removedIds

    if (removedIds.size === 0) return

    try {
      const entry = buildClipDeleteHistoryEntry({
        projectId: rid, tracks: snapshot, clipIds: removedIds,
        recoveryIdsByClipId: deletion.recoveryIdsByClipId,
        recoveryOperationId: deletion.recoveryOperationId,
      })

      if (entry.data.items.length > 0) historyPush(entry)
    } catch {}

    removeLocalClips(removedIds)
    reconcileSelectionAfterDelete(removedIds)
  })

  const duplicateSelectedClips = tracked(trackEdit, async () => {
    const selectedIds = selectedClipIds()

    if (selectedIds.size === 0) return
    const writableSelectedIds = getWritableSelectedClipIds(selectedIds)

    if (writableSelectedIds.size === 0) return

    const tsSnapshot = tracks()
    const byTrack = new Map<Track['id'], { track: RuntimeTrack; clips: RuntimeClip[] }>()

    for (const track of tsSnapshot) {
      const selected = track.clips.filter(clip => writableSelectedIds.has(clip.id))

      if (selected.length > 0) byTrack.set(track.id, { track, clips: selected })
    }

    const pending: BatchClipCreateItem[] = []

    for (const [trackId, { track, clips: clipsToDup }] of byTrack.entries()) {
      const sorted = clipsToDup.slice().sort((left, right) => left.startSec - right.startSec)
      const groupStart = Math.min(...sorted.map(clip => clip.startSec))
      const groupEnd = Math.max(...sorted.map(clip => clip.startSec + clip.duration))
      const baseStart = groupEnd + 0.0001
      const simulatedClips = track.clips.map(clip => ({ ...clip }))

      for (const clip of sorted) {
        if (!isClipCompatibleWithTrack(track, clip)) continue
        const offset = clip.startSec - groupStart
        const desiredStart = baseStart + offset

        const safeStart = gridEnabled()
          ? calcNonOverlapStartGridAligned(simulatedClips, null, desiredStart, clip.duration, bpm(), gridDenominator())
          : calcNonOverlapStart(simulatedClips, null, desiredStart, clip.duration)

        pending.push({
          trackId,
          freezeSourceClipKey: trackFreezeClipKey(clip),
          buffer: clip.buffer ?? audioBufferCache.getBuffer(clip.id) ?? null,
          clip: {
            ...buildClipCreateSnapshot(clip, { preserveHistoryRef: false }),
            startSec: safeStart,
          },
        })
        simulatedClips.push({ ...clip, startSec: safeStart })
      }
    }

    const rid = projectId()

    if (rid && isLocalId('project', rid) && pending.length > 0) {
      const created = await createProjectedLocalClips({
        projectId: rid,
        items: pending,
        insertLocalClip,
        removeLocalClips,
        audioBufferCache: audioBufferCache.writer,
        canProject: () => projectId() === rid,
      }).catch(refuseEdit('Duplicate refused'))

      if (!created) return
      const nextSelection = buildCreatedClipSelection(created)

      if (nextSelection) {
        selection.selectClipGroup(nextSelection)
      }

      for (const item of created) {
        pushClipCreateHistory({
          historyPush,
          projectId: rid,
          trackId: item.trackId,
          trackRef: getTrackHistoryRef(tsSnapshot.find((entry) => entry.id === item.trackId)),
          clipId: item.clipId,
          clip: item.clip,
        })
      }

      return
    }

    const uid = userId()

    if (!rid || !uid || pending.length === 0) return

    const basisTempoBpm = bpm()

    const created = await createProjectedClips({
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
      audioBufferCache: audioBufferCache.writer,
      grantClipWrites,
      grantScope: { projectId: rid, userId: uid },
    }).catch(refuseEdit('Duplicate refused'))

    if (!created) return

    for (const item of created) {
      pushClipCreateHistory({
        historyPush,
        projectId: rid,
        trackId: item.trackId,
        trackRef: getTrackHistoryRef(tsSnapshot.find((entry) => entry.id === item.trackId)),
        clipId: item.clipId,
        clip: item.clip,
        basisTempoBpm,
      })
    }

    const nextSelection = buildCreatedClipSelection(created)

    if (nextSelection) {
      selection.selectClipGroup(nextSelection)
    }
  })

  const splitGate = createSplitGate()

  const splitPlan = (target: SplitTarget) => planTimelineSplit({
    tracks: tracks(),
    bpm: bpm(),
    canSplitClip: (clipId) => canWriteClip(clipId) && (!canEditClip || canEditClip(clipId)),
    target,
  })

  const timelineSplitPlan = () => splitPlan(timelineSplitTarget(selection.rangeSelection(), selection.insertMarker()))

  const clipSplitPlan = (clipId: string) => splitPlan({ cuts: [selection.insertMarker().sec], clipId })

  const splitClips = tracked(trackEdit, async (plan: PlannedClipSplit[]) => {
    const rid = projectId()

    if (!rid || plan.length === 0) return
    const release = splitGate.claim(plan)

    if (!release) return

    const split = await commitTimelineSplit({
      projectId: rid,
      userId: userId(),
      basisTempoBpm: bpm(),
      plan,
      insertLocalClip,
      removeLocalClips,
      commitClipTiming,
      audioBufferCache: audioBufferCache.writer,
      bufferOf: (clip) => clip.buffer ?? audioBufferCache.getBuffer(clip.id) ?? null,
      grantClipWrites,
    }).catch(refuseEdit('Split refused', splitRefusals)).finally(release)

    if (!split) return

    // A cloud split the outbox still holds has no entry yet; the outbox pushes it when the server applies the split.
    if (split.entry) historyPush(split.entry)
    const nextSelection = buildCreatedClipSelection(split.created)

    if (nextSelection) selection.selectClipGroup(nextSelection)
  })

  const splitTimelineSelection = () => splitClips(timelineSplitPlan())

  const splitClipAtInsertMarker = (clipId: string) => splitClips(clipSplitPlan(clipId))

  const consolidating = new Set<string>()

  const consolidatePlan = () => planMidiConsolidate({
    tracks: tracks(),
    bpm: bpm(),
    canEditClip: (clipId) => canWriteClip(clipId) && (!canEditClip || canEditClip(clipId)),
    selectedClipIds: selection.selectedClipIds(),
    range: selection.rangeSelection(),
  })

  const consolidateTimelineSelection = tracked(trackEdit, async () => {
    const rid = projectId()
    const uid = userId()

    if (!rid || (!isLocalId('project', rid) && !uid)) return
    // A piano roll edit still in flight must be in the merged clip.
    await flushMidiProjectWrites(rid)
    const { plan, reason } = consolidatePlan()

    if (reason) {
      notify('Consolidate refused', reason)

      return
    }

    const sourceIds = plan.flatMap((planned) => planned.sources.map((clip) => clip.id))

    // A clip takes one consolidate at a time: a second command planned against the same sources would merge them again.
    if (sourceIds.length === 0 || sourceIds.some((clipId) => consolidating.has(clipId))) return

    for (const clipId of sourceIds) consolidating.add(clipId)

    const consolidated = await commitTimelineConsolidate({
      projectId: rid,
      userId: uid,
      basisTempoBpm: bpm(),
      tracks: tracks(),
      plan,
      insertLocalClip,
      removeLocalClips,
      audioBufferCache: audioBufferCache.writer,
      grantClipWrites,
    }).catch(refuseEdit('Consolidate refused', consolidateRefusals)).finally(() => {
      for (const clipId of sourceIds) consolidating.delete(clipId)
    })

    if (!consolidated) return
    historyPush(consolidated.entry)
    const nextSelection = buildCreatedClipSelection(consolidated.consolidated)

    if (nextSelection) selection.selectClipGroup(nextSelection)
  })

  const consolidateCommand = () => {
    const { plan, reason } = consolidatePlan()

    return { enabled: reason === undefined && plan.length > 0, reason, run: () => { void consolidateTimelineSelection() } }
  }

  const rangeEdit = createTimelineRangeEdit({
    project: { id: projectId, userId },
    timeline: { tracks, displayTrackIds, canWriteTrack, bpm, playheadSec, automationEnvelopes, selection },
    clips: { insertLocalClip, removeLocalClips, audioBufferCache: audioBufferCache.writer, grantClipWrites },
    control: { convexClient, convexApi },
    getWritableSelectedClipIds,
    applyAutomationEnvelope,
    historyPush,
    trackEdit,
    refuseFrozenEdit: refuseEdit,
    notify,
    deleteSelectedClips,
    duplicateSelectedClips,
    refreshLocalTimeline,
    requestDeleteTrack: (trackId) => requestDeleteTrack(trackId),
  })


  const writableTimelineClipEntries = () => {
    const entries = tracks().flatMap((track) => track.clips.map((clip) => ({ trackId: track.id, clipId: clip.id })))
    const writableIds = getWritableSelectedClipIds(new Set(entries.map((entry) => entry.clipId)))

    return entries.filter((entry) => writableIds.has(entry.clipId))
  }

  const selectAllTimelineClips = () => {
    const entries = writableTimelineClipEntries()
    const first = entries[0]

    if (!first) return
    selection.selectClipGroup({
      trackId: first.trackId,
      clipIds: entries.map((entry) => entry.clipId),
      primaryClipId: first.clipId,
    })
  }


  // Synchronous, so a refused delete neither opens the confirmation nor stops the take.
  const refuseLockedTrackDelete = (snapshot: readonly RuntimeTrack[], trackId: Track['id']) => {
    const refusal = recordingTargetLock?.refuseDelete(collectTrackDeleteIds(snapshot, trackId))

    if (refusal) notify(RECORDING_TARGET_LOCKED_BADGE, refusal)

    return refusal !== undefined
  }

  const performDeleteTrack = tracked(trackEdit, async (trackId: Track['id']) => {
    const rid = projectId()

    if (!rid || !canWriteTrack(trackId) || refuseLockedTrackDelete(tracks(), trackId)) return
    await flushMidiProjectWrites(rid)
    const snapshot = tracks()
    const track = snapshot.find(entry => entry.id === trackId)

    if (!track) return
    const deletedTrackIds = collectTrackDeleteIds(snapshot, trackId)

    const trackAutomation = automationEnvelopes().filter((envelope) => (
      envelope.target.kind === 'track' && deletedTrackIds.has(envelope.target.trackId)
    ))

    const completeDeletedTrack = (historyEntries: ReturnType<typeof buildTrackDeleteHistoryEntry>[]) => {
      const sectionEntry = buildSectionHistoryEntry(rid, historyEntries)

      if (sectionEntry) historyPush(sectionEntry)

      for (const envelope of trackAutomation) applyAutomationEnvelope(undefined, envelope.targetKey)

      for (const deletedTrackId of deletedTrackIds) removeLocalTrack(deletedTrackId)
      const next = snapshot.filter(entry => !deletedTrackIds.has(entry.id))

      if (next.length > 0) {
        selection.selectTrackTarget(next[0].id, { clearClipSelection: true })
      } else {
        selection.selectMasterTarget()
      }
    }

    if (rid && isLocalId('project', rid)) {
      const historyEntries: ReturnType<typeof buildTrackDeleteHistoryEntry>[] = []

      try {
        for (const deletedTrack of snapshot.filter((entry) => deletedTrackIds.has(entry.id))) {
          historyEntries.push(buildTrackDeleteHistoryEntry({
            projectId: rid,
            track: deletedTrack,
            tracks: snapshot,
            effects: await loadTrackEffectSnapshot(rid, deletedTrack.id),
            automation: trackAutomation.filter((envelope) => envelope.target.kind === 'track' && envelope.target.trackId === deletedTrack.id),
            sidechainRoutes: sidechainRoutes(),
          }))
        }
      } catch {
        showTrackDeleteFailure(null)

        return
      }

      if (refuseLockedTrackDelete(tracks(), trackId)) return

      for (const deletedTrackId of deletedTrackIds) {
        await createLocalTimelineRepository(rid).deleteTrack(deletedTrackId)
      }

      completeDeletedTrack(historyEntries)

      return
    }

    const uid = userId()

    if (!uid) return

    const historyEntries: ReturnType<typeof buildTrackDeleteHistoryEntry>[] = []

    try {
      if (rid) {
        for (const deletedTrack of snapshot.filter((entry) => deletedTrackIds.has(entry.id))) {
          historyEntries.push(buildTrackDeleteHistoryEntry({
            projectId: rid,
            track: deletedTrack,
            tracks: snapshot,
            effects: await loadTrackEffectSnapshot(rid, deletedTrack.id),
            automation: trackAutomation.filter((envelope) => envelope.target.kind === 'track' && envelope.target.trackId === deletedTrack.id),
            sidechainRoutes: sidechainRoutes(),
          }))
        }
      }
    } catch {
      showTrackDeleteFailure(null)

      return
    }

    // A take can start while the delete is being prepared; the durable write must see the lock as it is now.
    if (refuseLockedTrackDelete(tracks(), trackId)) return

    const result = await convexClient.mutation(
      convexApi.tracks.remove,
      buildTrackDeleteMutationInput({ trackId }),
    )

    if (result.status !== 'deleted') {
      showTrackDeleteFailure(result)

      return
    }

    completeDeletedTrack(historyEntries)
  })

  const requestDeleteTrack = (trackId: Track['id']) => {
    const snapshot = tracks()
    const track = snapshot.find(entry => entry.id === trackId)

    if (!track || !canWriteTrack(trackId) || refuseLockedTrackDelete(snapshot, trackId)) return

    const deletedTrackIds = collectTrackDeleteIds(snapshot, trackId)
    const hasDeletedClips = snapshot.some((entry) => deletedTrackIds.has(entry.id) && entry.clips.length > 0)

    if (hasDeletedClips) {
      setPendingDeleteTrackId(trackId)
      setConfirmOpen(true)

      return
    }

    void performDeleteTrack(trackId)
  }

  return {
    onClipPointerUp,
    deleteSelectedClips,
    duplicateSelectedClips,
    splitTimelineSelection,
    insertMidiClip,
    consolidateTimelineSelection,
    consolidateCommand,
    splitClipAtInsertMarker,
    canSplitTimelineSelection: () => timelineSplitPlan().length > 0,
    canSplitClipAtInsertMarker: (clipId) => clipSplitPlan(clipId).length > 0,
    ...rangeEdit,
    performDeleteTrack,
    requestDeleteTrack,
    hasWritableSelectedClips: () => getWritableSelectedClipIds(selectedClipIds()).size > 0,
    hasWritableClips: () => writableTimelineClipEntries().length > 0,
    selectAllTimelineClips,
  }
}
