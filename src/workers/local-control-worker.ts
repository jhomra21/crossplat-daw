/// <reference lib="webworker" />

import { commitMidiThroughLocalControl } from '../lib/local-control/local-control-midi-commit'
import { LocalControlServiceError } from '../lib/local-control/local-control-service'
import type {
  LocalControlWorkerFailure,
  LocalControlWorkerRequest,
  LocalControlWorkerResponse,
} from '../lib/local-control/local-control-worker-protocol'
import { deliverLocalProjectChanges } from '../lib/local-project-changes'
import { openLocalProjectDb } from '../lib/local-project-db'
import { MidiEditorClipConflictError, MidiEditorConflictError } from '../lib/midi/midi-editor-operations'

declare const self: DedicatedWorkerGlobalScope

const post = (response: LocalControlWorkerResponse) => self.postMessage(response)

const describe = (cause: unknown): LocalControlWorkerFailure => {
  if (cause instanceof LocalControlServiceError) return { kind: 'control', data: cause.data }
  const message = cause instanceof Error ? cause.message : String(cause)

  if (cause instanceof MidiEditorClipConflictError) return { kind: 'clip-conflict', message }

  return { kind: cause instanceof MidiEditorConflictError ? 'note-conflict' : 'other', message }
}

deliverLocalProjectChanges((projectId) => post({ kind: 'changed', projectId }))

self.onmessage = ({ data }: MessageEvent<LocalControlWorkerRequest>) => {
  if (data.kind === 'open') {
    // Opened ahead of the first edit; a failure shows when that edit is saved.
    openLocalProjectDb(data.projectId).catch(() => undefined)

    return
  }

  commitMidiThroughLocalControl(data).then(
    (result) => post({ kind: 'done', id: data.id, result }),
    (cause: unknown) => post({ kind: 'failed', id: data.id, failure: describe(cause) }),
  )
}
