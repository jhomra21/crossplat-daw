import { commitMidiOperations } from '~/lib/midi/midi-editor-operations'
import { createLocalControlService } from './local-control-service'
import type { MidiCommitRequest } from './local-control-worker-protocol'

/** Commits note edits of a local project where it is called: in the control worker, or on the page without one. */
export const commitMidiThroughLocalControl = (request: MidiCommitRequest) => {
  // The pending MIDI writes are the caller's own, so the service must not wait for them.
  const service = createLocalControlService({
    actor: { subject: 'timeline-midi-editor' },
    projectId: request.projectId,
    excludePendingWriteKinds: ['midi'],
  })

  return commitMidiOperations({
    snapshotV2: () => service.snapshotV2({ projectId: request.projectId }),
    commit: service.commit,
  }, request)
}
