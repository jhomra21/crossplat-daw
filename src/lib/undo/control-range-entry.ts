import type { ControlActionV1, ControlCommitRequestV1, TrackRefV1 } from '@daw-browser/control'
import { assertDefined } from '@daw-browser/shared'
import { flushMidiProjectWrites } from '~/lib/midi/editor-persistence'
import { isProjectControlError, isProjectControlRevisionConflict } from '~/lib/project-control-client'
import type { Deps } from './exec'
import { isLocalHistoryProject } from './history-persistence'
import { buildHistoryRefIndex, resolveTrackId } from './refs'
import type { HistoryEntry } from './types'

export async function applyControlRangeDeleteEntry(
  entry: Extract<HistoryEntry, { type: 'control-range-delete' }>,
  deps: Deps,
  direction: 'undo' | 'redo',
) {
  const control = assertDefined(deps.controlClient, 'Control client is unavailable for range deletion history.')
  await flushMidiProjectWrites(deps.projectId)

  if (direction === 'undo') {
    if (entry.data.restoreOperationId === undefined || entry.data.restoreExpectedRevision === undefined) {
      const snapshot = await control.snapshotV2()
      entry.data.restoreOperationId = crypto.randomUUID()
      entry.data.restoreExpectedRevision = snapshot.project.revision
      deps.persistHistory?.()
    }

    const restoreRequest = (): ControlCommitRequestV1 => ({
      version: 'v1',
      projectId: deps.projectId,
      expectedRevision: entry.data.restoreExpectedRevision,
      idempotencyKey: entry.data.restoreOperationId!,
      actions: [{ kind: 'recovery.restore', recovery: { id: entry.data.recoveryId } }],
    })

    let restored

    try {
      restored = await control.commitV1(restoreRequest())
    } catch (error) {
      if (isProjectControlRevisionConflict(error)) {
        entry.data.restoreOperationId = undefined
        entry.data.restoreExpectedRevision = undefined
        const snapshot = await control.snapshotV2()
        entry.data.restoreOperationId = crypto.randomUUID()
        entry.data.restoreExpectedRevision = snapshot.project.revision
        deps.persistHistory?.()

        try {
          restored = await control.commitV1(restoreRequest())
        } catch (retryError) {
          if (isProjectControlRevisionConflict(retryError)) {
            entry.data.restoreOperationId = undefined
            entry.data.restoreExpectedRevision = undefined
            deps.persistHistory?.()
          }

          throw retryError
        }
      } else if (isProjectControlError(error)) {
        throw error
      } else {
        restored = await control.commitV1(restoreRequest())
      }
    }

    if (!restored.applied) throw new Error('Range deletion undo did not restore the project.')
    entry.data.restoreOperationId = undefined
    entry.data.restoreExpectedRevision = undefined
    deps.persistHistory?.()

    if (isLocalHistoryProject(deps)) await deps.actions.refreshLocalTimeline?.()
    deps.actions.pauseTimelineFollow?.()

    return
  }

  const index = buildHistoryRefIndex(deps.getHistoryEntries(), deps.getTracks())

  const trackIds = entry.data.trackRefs.map((trackRef) => (
    assertDefined(resolveTrackId(index, trackRef), 'Track not found for range deletion history')
  ))

  const range = {
    tracks: trackIds.map((id) => ({ source: 'persisted', id }) satisfies TrackRefV1),
    startSec: entry.data.startSec,
    endSec: entry.data.endSec,
  }

  const action: ControlActionV1 = entry.data.moveToStartSec === undefined
    ? { kind: 'timeline.range.delete', ...range }
    : { kind: 'timeline.range.move', ...range, toStartSec: entry.data.moveToStartSec }

  if (entry.data.deleteOperationId === undefined || entry.data.deleteExpectedRevision === undefined) {
    const snapshot = await control.snapshotV2()

    const preview = await control.previewV1({
      version: 'v1',
      projectId: deps.projectId,
      expectedRevision: snapshot.project.revision,
      actions: [action],
    })

    if (!preview.applied) throw new Error('Range deletion redo did not change the project.')

    const approval = preview.approval?.required
      ? await control.requestApprovalV1({
        version: 'v1',
        projectId: deps.projectId,
        expectedRevision: snapshot.project.revision,
        actions: [action],
      })
      : undefined

    entry.data.deleteOperationId = crypto.randomUUID()
    entry.data.deleteExpectedRevision = snapshot.project.revision
    entry.data.deleteApprovalToken = approval?.approvalToken
    deps.persistHistory?.()
  }

  const commitRequest = (): ControlCommitRequestV1 => ({
    version: 'v1',
    projectId: deps.projectId,
    expectedRevision: entry.data.deleteExpectedRevision,
    idempotencyKey: entry.data.deleteOperationId!,
    approvalToken: entry.data.deleteApprovalToken,
    actions: [action],
  })

  let committed

  try {
    committed = await control.commitV1(commitRequest())
  } catch (error) {
    if (isProjectControlRevisionConflict(error)) {
      entry.data.deleteOperationId = undefined
      entry.data.deleteExpectedRevision = undefined
      entry.data.deleteApprovalToken = undefined
      deps.persistHistory?.()

      return await applyControlRangeDeleteEntry(entry, deps, direction)
    }

    if (isProjectControlError(error)) throw error
    committed = await control.commitV1(commitRequest())
  }

  const recovery = committed.recoveries.find((candidate) => (
    candidate.actionIndex === 0 && candidate.kind === 'timeline.range.delete'
  ))

  if (!recovery) throw new Error('Range deletion redo did not return a recovery descriptor.')
  entry.data.recoveryId = recovery.id
  entry.data.restoreOperationId = undefined
  entry.data.restoreExpectedRevision = undefined
  entry.data.deleteOperationId = undefined
  entry.data.deleteExpectedRevision = undefined
  entry.data.deleteApprovalToken = undefined
  deps.persistHistory?.()

  if (isLocalHistoryProject(deps)) await deps.actions.refreshLocalTimeline?.()
  deps.actions.pauseTimelineFollow?.()
}
