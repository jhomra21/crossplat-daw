import { createSignal, type Accessor } from 'solid-js'

import type { ControlActionV1, ControlCommitRequestV1, TrackRefV1 } from '@daw-browser/control'
import { isLocalId, type AutomationEnvelope } from '@daw-browser/shared'
import type { Track } from '@daw-browser/timeline-core/types'
import type { ClipBufferWriter } from '~/lib/clip-buffer-cache'
import { createProjectedClips, createProjectedLocalClips, type BatchClipCreateItem } from '~/lib/clip-create'
import type { convexApi, convexClient } from '~/lib/convex'
import { flushMidiProjectWrites } from '~/lib/midi/editor-persistence'
import type { OptimisticGrantScope } from '~/lib/optimistic-grant-scope'
import { createProjectControlClient, isProjectControlError, isProjectControlRevisionConflict } from '~/lib/project-control-client'
import { buildSharedClipCreateManyOperation, publishSharedTimelineOperation } from '~/lib/shared-timeline-operations-api'
import { createTimelineAutomationWriteAdapter } from '~/lib/timeline-automation-write-adapter'
import {
  buildAutomationFragment,
  buildSectionClipFragments,
  pasteAutomationFragment,
  type SectionAutomationFragment,
} from '~/lib/timeline-section-edit'
import { createTimelineSectionClipboard, type TimelineSectionClipboard } from '~/lib/timeline-section-clipboard'
import type { TimelineSelectionController } from '~/lib/timeline-selection'
import type { RuntimeTrack } from '~/lib/timeline-runtime-types'
import { buildAutomationEnvelopeHistoryEntry, buildControlRangeDeleteHistoryEntry } from '~/lib/undo/builders'
import { getTrackHistoryRef } from '~/lib/undo/refs'
import type { HistoryEntry } from '~/lib/undo/types'
import { userFacingError } from '~/lib/user-facing-error'

type RangeEditOptions = {
  project: { id: Accessor<string | undefined>; userId: Accessor<string | undefined> }
  timeline: {
    tracks: Accessor<RuntimeTrack[]>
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
  refuseFrozenEdit: (title: string) => (error: Error) => undefined
  notify: (title: string, message: string) => void
  refreshLocalTimeline: () => Promise<void>
  // The range commands fall back to these when no time range is selected.
  deleteSelectedClips: () => Promise<void>
  duplicateSelectedClips: () => Promise<void>
  requestDeleteTrack: (trackId: Track['id']) => void
}

const isString = (cause: unknown): cause is string => typeof cause === 'string'

export const buildSectionHistoryEntry = (projectId: string, entries: HistoryEntry[], basisTempoBpm?: number): HistoryEntry | null => (
  entries.length > 0 ? { type: 'section-edit', projectId, basisTempoBpm, data: { entries } } : null
)

export const createTimelineRangeEdit = (options: RangeEditOptions) => {
  const { automationEnvelopes, bpm, playheadSec, selection, tracks } = options.timeline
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

  const pasteTimelineSectionAt = async (clipboard: TimelineSectionClipboard | null, destinationStartSec: number) => {
    const rid = projectId()

    if (!clipboard || !rid) return
    const historyEntries: HistoryEntry[] = []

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
    let created: Array<{ trackId: Track['id']; clipId: string; clip: BatchClipCreateItem['clip'] }> = []
    const uid = userId()
    // The clips, the automation and the undo entry of one paste name the same tempo.
    const basisTempoBpm = bpm()

    if (isLocalId('project', rid)) {
      const local = await createProjectedLocalClips({
        projectId: rid,
        items: pending,
        insertLocalClip,
        removeLocalClips,
        audioBufferCache,
        canProject: () => projectId() === rid,
      }).catch(refuseFrozenEdit('Paste refused'))

      if (!local) return
      created = local
    } else if (uid) {
      const cloud = await createProjectedClips({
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

      if (!cloud) return
      created = cloud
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
      const existing = envelopesByTargetKey.get(fragment.sourceTargetKey)

      const next = pasteAutomationFragment({
        envelope: existing,
        fragment,
        projectId: rid,
        destinationStartSec,
        updatedAt,
        retempo: { fromBpm: basisTempoBpm, toBpm: automationBasisTempoBpm },
      })

      // Device lanes of a frozen track refuse; its clips are already pasted and its volume lane passes.
      if (await automationWriter.setEnvelope(next).catch(refuseFrozenEdit('Automation paste refused'))) {
        historyEntries.push(buildAutomationEnvelopeHistoryEntry({ projectId: rid, before: existing ?? null, after: next, basisTempoBpm: automationBasisTempoBpm }))
        applyAutomationEnvelope(next, next.targetKey)
      }
    }

    const historyEntry = buildSectionHistoryEntry(rid, historyEntries, basisTempoBpm)

    if (historyEntry) historyPush(historyEntry)

    const destinationRange = {
      startSec: destinationStartSec,
      endSec: destinationStartSec + clipboard.durationSec,
      trackIds: clipboard.trackIds,
      primaryTrackId: clipboard.trackIds[0] ?? null,
    }

    selection.selectTimeRange(destinationRange)
  }

  const pasteTimelineSelectionAt = async (destinationStartSec: number) => {
    await pasteTimelineSectionAt(sectionClipboard.read(), destinationStartSec)
  }

  const duplicateTimelineSelection = async () => {
    const range = selection.rangeSelection()

    if (!range) {
      await duplicateSelectedClips()

      return
    }

    await pasteTimelineSectionAt(buildTimelineSectionClipboard(range), range.endSec)
  }

  const pasteTimelineSelection = () => {
    if (!sectionClipboard.read() || !projectId()) return false
    const range = selection.rangeSelection()
    void pasteTimelineSelectionAt(range?.startSec ?? playheadSec())

    return true
  }

  type RangeSelection = NonNullable<ReturnType<TimelineSelectionController['rangeSelection']>>

  // Resolves false when the edit could not be committed; the user has been told why. A preview that changes nothing commits nothing and still resolves true.
  const commitRangeAction = async (
    range: RangeSelection,
    action: Extract<ControlActionV1, { kind: 'timeline.range.delete' | 'timeline.range.move' }>,
    failure: { title: string; message: string },
  ) => {
    const rid = projectId()
    const uid = userId()

    if (!rid || (!isLocalId('project', rid) && !uid)) return false
    await flushMidiProjectWrites(rid)
    const control = createProjectControlClient({ projectId: rid, userId: uid, convexClient, convexApi })
    const snapshotTracks = tracks()

    const runCommit = async () => {
      const snapshot = await control.snapshotV2()

      const request = {
        version: 'v1' as const,
        projectId: rid,
        expectedRevision: snapshot.project.revision,
        actions: [action],
      }

      const preview = await control.previewV1(request)

      if (!preview.applied) return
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
      const recovery = commit.recoveries.find((entry) => entry.actionIndex === 0 && entry.kind === 'timeline.range.delete')

      if (!recovery) throw new Error('Range edit did not return a recovery descriptor.')

      historyPush(buildControlRangeDeleteHistoryEntry({
        projectId: rid,
        tracks: snapshotTracks,
        trackIds: range.trackIds,
        startSec: range.startSec,
        endSec: range.endSec,
        moveToStartSec: action.kind === 'timeline.range.move' ? action.toStartSec : undefined,
        recoveryId: recovery.id,
        basisTempoBpm: snapshot.project.tempoBpm,
      }))
    }

    const commitOnce = async () => {
      try {
        await runCommit()

        return true
      } catch (error) {
        if (!isProjectControlRevisionConflict(error)) {
          notify(failure.title, userFacingError(error, failure.message))

          return false
        }

        try {
          await runCommit()

          return true
        } catch (retryError) {
          notify(failure.title, userFacingError(retryError, failure.message))

          return false
        }
      }
    }

    const committed = await commitOnce()

    // The control commit rewrote the stored clips beside the timeline, so the timeline reads them again.
    if (committed && isLocalId('project', rid)) await refreshLocalTimeline()

    return committed
  }

  const rangeTracks = (range: RangeSelection) => range.trackIds.map((id) => ({ source: 'persisted', id }) satisfies TrackRefV1)

  const deleteRange = (range: RangeSelection) => commitRangeAction(
    range,
    { kind: 'timeline.range.delete', tracks: rangeTracks(range), startSec: range.startSec, endSec: range.endSec },
    { title: 'Section delete failed', message: 'This selected range could not be deleted.' },
  )

  // Moves what the range covers to toStartSec and selects the range there. A refused move leaves the selection where it was.
  const moveRange = async (range: RangeSelection, toStartSec: number) => {
    const rid = projectId()

    const moved = await commitRangeAction(
      range,
      { kind: 'timeline.range.move', tracks: rangeTracks(range), startSec: range.startSec, endSec: range.endSec, toStartSec },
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
    moveTimelineRange: moveRange,
    hasTimelineClipboard,
  }
}
