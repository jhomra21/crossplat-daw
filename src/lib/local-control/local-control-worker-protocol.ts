import type { ControlErrorV1 } from '@daw-browser/control'
import type { MidiEditorOperation, MidiOperationsCommit } from '~/lib/midi/midi-editor-operations'

export type MidiCommitRequest = { projectId: string; clipId: string; operations: readonly MidiEditorOperation[] }

export type LocalControlWorkerRequest =
  | { kind: 'open'; projectId: string }
  | ({ kind: 'commit-midi'; id: number } & MidiCommitRequest)

// An error loses its class in a message; `kind` names the ones the page tells apart.
export type LocalControlWorkerFailure =
  | { kind: 'control'; data: ControlErrorV1 }
  | { kind: 'clip-conflict' | 'note-conflict' | 'other'; message: string }

export type LocalControlWorkerResponse =
  | { kind: 'changed'; projectId: string }
  | { kind: 'done'; id: number; result: MidiOperationsCommit }
  | { kind: 'failed'; id: number; failure: LocalControlWorkerFailure }
