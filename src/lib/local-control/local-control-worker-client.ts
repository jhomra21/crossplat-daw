import { notifyLocalProjectChanged } from '~/lib/local-project-changes'
import { flushLocalProjectPendingWrites } from '~/lib/local-project-pending-writes'
import { getLocalEntityWriteQueueIfCreated } from '~/lib/local-write-queue'
import {
  MidiEditorClipConflictError,
  MidiEditorConflictError,
  type MidiOperationsCommit,
} from '~/lib/midi/midi-editor-operations'
import { trackRepositoryWrite } from '~/lib/timeline-repository/local-timeline-repository'
import { commitMidiThroughLocalControl } from './local-control-midi-commit'
import { LocalControlServiceError } from './local-control-service'
import type {
  LocalControlWorkerFailure,
  LocalControlWorkerRequest,
  LocalControlWorkerResponse,
  MidiCommitRequest,
} from './local-control-worker-protocol'

class WorkerLostError extends Error {}

type Waiting = { resolve: (result: MidiOperationsCommit) => void; reject: (error: Error) => void }

type ControlWorker = { post: (request: LocalControlWorkerRequest) => void; waiting: Map<number, Waiting>; lost: boolean }

// One worker for the page, for every project it opens. Undefined before the first use and after a worker was lost.
let current: ControlWorker | undefined

// A worker that never answered (its file is gone after an update, or the browser refuses it) is not started again.
let refused = false

let lastRequestId = 0

const toError = (failure: LocalControlWorkerFailure) => {
  if (failure.kind === 'control') return new LocalControlServiceError(failure.data)

  if (failure.kind === 'clip-conflict') return new MidiEditorClipConflictError(failure.message)

  return failure.kind === 'note-conflict' ? new MidiEditorConflictError(failure.message) : new Error(failure.message)
}

const startWorker = (): ControlWorker => {
  const worker = new Worker(new URL('../../workers/local-control-worker.ts', import.meta.url), { type: 'module' })
  const waiting = new Map<number, Waiting>()
  let answered = false

  worker.onmessage = ({ data }: MessageEvent<LocalControlWorkerResponse>) => {
    answered = true

    if (data.kind === 'changed') {
      notifyLocalProjectChanged(data.projectId)

      return
    }

    const request = waiting.get(data.id)
    waiting.delete(data.id)

    if (data.kind === 'done') request?.resolve(data.result)
    else request?.reject(toError(data.failure))
  }

  worker.onerror = (event) => {
    console.error('The local control worker stopped; its work continues on the page.', event.message)
    worker.terminate()
    refused = !answered
    started.lost = true

    if (current === started) current = undefined

    for (const request of waiting.values()) request.reject(new WorkerLostError())
    waiting.clear()
  }

  const started: ControlWorker = { post: (request) => worker.postMessage(request), waiting, lost: false }

  return started
}

// Only a page starts one: a command-line process has nothing to keep responsive.
const controlWorker = () => {
  if (refused || !('document' in globalThis)) return undefined
  current ??= startWorker()

  return current
}

/** Starts the worker and lets it open the project, so the first edit does not wait for either. */
export const openLocalControlWorker = (projectId: string) => controlWorker()?.post({ kind: 'open', projectId })

const commitInWorker = (worker: ControlWorker, request: MidiCommitRequest) => new Promise<MidiOperationsCommit>((resolve, reject) => {
  if (worker.lost) return reject(new WorkerLostError())
  lastRequestId += 1
  worker.waiting.set(lastRequestId, { resolve, reject })
  worker.post({ kind: 'commit-midi', id: lastRequestId, ...request })
})

export const commitLocalMidiOperations = async (request: MidiCommitRequest): Promise<MidiOperationsCommit> => {
  const worker = controlWorker()

  // The service waits for the page's writes itself, so it cannot run as one of them.
  if (!worker) return commitMidiThroughLocalControl(request)
  // The worker sees stored rows only: what the page still holds is written first, and what it writes next waits.
  await flushLocalProjectPendingWrites(request.projectId, { excludeKinds: ['midi'] })

  return trackRepositoryWrite(request.projectId, async () => {
    // A write that failed since then still holds a whole row, with the notes from before this edit.
    await getLocalEntityWriteQueueIfCreated(request.projectId)?.flush()

    return await commitInWorker(worker, request)
  }).catch((error) => {
    if (error instanceof WorkerLostError) return commitMidiThroughLocalControl(request)
    throw error
  })
}
