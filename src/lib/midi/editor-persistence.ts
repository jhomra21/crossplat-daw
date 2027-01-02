import { controlCommitResultSchemaV1, projectSnapshotSchemaV2 } from '@daw-browser/control'
import { isLocalId, normalizeLegacyMidiClip, type JsonValue, type NormalizedLegacyMidiClip } from '@daw-browser/shared'
import { convexApi, convexClient } from '~/lib/convex'
import { commitLocalMidiOperations, openLocalControlWorker } from '~/lib/local-control/local-control-worker-client'
import { registerPendingLocalProjectWriteFlusher } from '~/lib/local-project-pending-writes'
import { getLocalEntityWriteQueue } from '~/lib/local-write-queue'
import {
  applyMidiEditorOperations,
  clipMidi,
  commitMidiOperations,
  errorCode,
  MidiEditorClipConflictError,
  MidiEditorConflictError,
  sameNote,
  type MidiEditorNote,
  type MidiEditorOperation,
} from '~/lib/midi/midi-editor-operations'
import type { RuntimeTrack } from '~/lib/timeline-runtime-types'

export { applyMidiEditorOperations, MidiEditorConflictError, type MidiEditorNote }

export type MidiEditorPersistenceError = {
  error: Error
  retryable: boolean
  operationIds?: string[]
}

type MidiAdapter = {
  clipId: string
  flush: () => Promise<void>
  discard: () => void
  hasOverlay: () => boolean
  project: (midi: NormalizedLegacyMidiClip) => NormalizedLegacyMidiClip
}

const midiAdapters = new Map<string, Set<MidiAdapter>>()
const midiCommitChains = new Map<string, Promise<void>>()
const projectionListeners = new Map<string, Set<() => void>>()

const adapterKey = (projectId: string) => projectId

const notifyMidiProjectProjection = (projectId: string) => {
  for (const listener of projectionListeners.get(adapterKey(projectId)) ?? []) listener()
}

export const subscribeMidiProjectProjection = (projectId: string, listener: () => void) => {
  const key = adapterKey(projectId)
  const listeners = projectionListeners.get(key) ?? new Set<() => void>()
  listeners.add(listener)
  projectionListeners.set(key, listeners)

  return () => {
    listeners.delete(listener)

    if (listeners.size === 0) projectionListeners.delete(key)
  }
}

const registerAdapter = (projectId: string, adapter: MidiAdapter) => {
  const key = adapterKey(projectId)
  const entries = midiAdapters.get(key) ?? new Set<MidiAdapter>()
  entries.add(adapter)
  midiAdapters.set(key, entries)

  return () => {
    entries.delete(adapter)

    if (entries.size === 0) midiAdapters.delete(key)
  }
}

const serializeProjectMidiCommit = async <Value>(
  projectId: string,
  callback: () => Promise<Value>,
): Promise<Value> => {
  const previous = midiCommitChains.get(projectId) ?? Promise.resolve()
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const chain = previous.then(() => gate, () => gate)
  midiCommitChains.set(projectId, chain)
  await previous

  try {
    return await callback()
  } finally {
    release?.()

    if (midiCommitChains.get(projectId) === chain) midiCommitChains.delete(projectId)
  }
}

export const flushMidiProjectWrites = async (projectId: string): Promise<void> => {
  await Promise.all(Array.from(midiAdapters.get(adapterKey(projectId)) ?? [], (adapter) => adapter.flush()))
}

export const flushAllMidiProjectWrites = async (): Promise<void> => {
  await Promise.all(Array.from(midiAdapters.values()).flatMap((entries) => (
    Array.from(entries, (adapter) => adapter.flush())
  )))
}

export const projectMidiProjectTracks = (
  projectId: string,
  tracks: RuntimeTrack[],
): RuntimeTrack[] => {
  const adapters = new Map(
    Array.from(midiAdapters.get(adapterKey(projectId)) ?? []).flatMap((adapter) => adapter.hasOverlay() ? [[adapter.clipId, adapter] as const] : []),
  )

  let changed = false

  // Playback and the clip lookup follow this list: what no pending edit touches stays the same object.
  const projected = tracks.map((track) => {
    if (!track.clips.some((clip) => clip.midi && adapters.has(clip.id))) return track
    changed = true

    return {
      ...track,
      clips: track.clips.map((clip) => {
        const adapter = clip.midi ? adapters.get(clip.id) : undefined

        return clip.midi && adapter ? { ...clip, midi: adapter.project(normalizeLegacyMidiClip(clip.midi)) } : clip
      }),
    }
  })

  return changed ? projected : tracks
}

export const discardMidiProjectWrites = (projectId: string): void => {
  for (const adapter of midiAdapters.get(adapterKey(projectId)) ?? []) adapter.discard()
}

const noteWithChannel = (note: NormalizedLegacyMidiClip['notes'][number]): MidiEditorNote => ({
  ...note,
  id: note.id ?? '',
  channel: note.channel ?? 1,
})

const isOperationReflected = (
  midi: NormalizedLegacyMidiClip,
  operation: MidiEditorOperation,
) => {
  if (operation.kind === 'set-input-channel') return midi.inputChannel === operation.inputChannel

  const note = midi.notes.find((candidate) => candidate.id === (
    operation.kind === 'insert' ? operation.note.id : operation.id
  ))

  if (operation.kind === 'insert') return note !== undefined && sameNote(noteWithChannel(note), operation.note)

  if (operation.kind === 'delete') return note === undefined

  return note !== undefined
    && (operation.changes.beat === undefined || note.beat === operation.changes.beat)
    && (operation.changes.length === undefined || note.length === operation.changes.length)
    && (operation.changes.pitch === undefined || note.pitch === operation.changes.pitch)
    && (operation.changes.velocity === undefined || note.velocity === operation.changes.velocity)
    && (operation.changes.channel === undefined || (note.channel ?? 1) === operation.changes.channel)
}

const midiFingerprint = (midi: NormalizedLegacyMidiClip) => JSON.stringify(midi)

type AwaitingMidiReconciliation = {
  commitRevision: number
  operations: MidiEditorOperation[]
}

export const createAwaitingMidiReconciliation = (
  operations: readonly MidiEditorOperation[],
  commitRevision = 0,
): AwaitingMidiReconciliation => ({
  commitRevision,
  operations: [...operations],
})

export const reconcileAwaitingMidiReconciliation = (
  overlay: AwaitingMidiReconciliation,
  midi: NormalizedLegacyMidiClip,
): AwaitingMidiReconciliation | undefined => {
  const operations = reconcileMidiEditorOperations(midi, overlay.operations)

  return operations.length > 0 ? { ...overlay, operations } : undefined
}

export const reconcileMidiEditorOperations = (
  midi: NormalizedLegacyMidiClip,
  operations: readonly MidiEditorOperation[],
) => operations.filter((operation) => !isOperationReflected(midi, operation))

export const projectMidiEditorOperations = (
  midi: NormalizedLegacyMidiClip,
  operations: readonly MidiEditorOperation[],
): NormalizedLegacyMidiClip => reconcileMidiEditorOperationBatch(midi, operations).midi

export const reconcileMidiEditorOperationBatch = (
  midi: NormalizedLegacyMidiClip,
  operations: readonly MidiEditorOperation[],
): MidiEditorOperationBatch => {
  let projected = midi
  const conflicts: MidiEditorOperation[] = []

  for (const operation of operations) {
    try {
      projected = applyMidiEditorOperations(projected, [operation])
    } catch (error) {
      if (!(error instanceof MidiEditorConflictError)) throw error
      conflicts.push(operation)
    }
  }

  return { midi: projected, conflicts }
}

type MidiEditorOperationBatch = {
  midi: NormalizedLegacyMidiClip
  conflicts: MidiEditorOperation[]
}

const coalesceOperations = (operations: readonly MidiEditorOperation[]) => {
  const result: MidiEditorOperation[] = []

  for (const operation of operations) {
    const entryKey = (entry: MidiEditorOperation) => entry.kind === 'insert'
      ? entry.note.id
      : entry.kind === 'set-input-channel' ? 'input-channel' : entry.id

    const index = result.findIndex((entry) => entryKey(entry) === entryKey(operation))
    const previous = index < 0 ? undefined : result[index]

    if (previous?.kind === 'insert' && operation.kind === 'update') {
      result[index] = { kind: 'insert', note: { ...previous.note, ...operation.changes } }
    } else if (previous?.kind === 'insert' && operation.kind === 'delete') {
      result.splice(index, 1)
    } else if (previous?.kind === 'update' && operation.kind === 'update') {
      result[index] = { kind: 'update', id: operation.id, changes: { ...previous.changes, ...operation.changes } }
    } else if (previous?.kind === 'update' && operation.kind === 'delete') {
      result[index] = operation
    } else if (previous?.kind === 'delete' && operation.kind === 'update') {
      continue
    } else if (operation.kind === 'set-input-channel') {
      if (index >= 0) result[index] = operation
      else result.push(operation)
    } else {
      result.push(operation)
    }
  }

  return result
}

const terminalError = (cause: unknown) => (
  cause instanceof MidiEditorConflictError
  || errorCode(cause) === 'not-found'
  || errorCode(cause) === 'validation'
  || errorCode(cause) === 'limit-exceeded'
  || errorCode(cause) === 'forbidden'
  || errorCode(cause) === 'authorization'
)

const asError = (cause: unknown) => (
  cause instanceof Error ? cause : new Error('Unable to save MIDI changes.')
)

const operationId = (operation: MidiEditorOperation) => (
  operation.kind === 'insert' ? operation.note.id
    : operation.kind === 'set-input-channel' ? 'input-channel'
      : operation.id
)

const cloudControl = (projectId: string) => ({
  snapshotV2: async () => projectSnapshotSchemaV2.parse(await convexClient.query(convexApi.control.snapshotV2, { projectId })),
  commit: async (request: JsonValue) => (
    controlCommitResultSchemaV1.parse(await convexClient.mutation(convexApi.control.commitV1, { request }))
  ),
})

export const createMidiEditorPersistence = (input: {
  projectId: string
  clipId: string
  onCommitted?: (midi: NormalizedLegacyMidiClip) => void
  onError?: (error: MidiEditorPersistenceError) => void
  onSettled?: () => void
}) => {
  const local = isLocalId('project', input.projectId)

  // A local project commits in the control worker, a cloud project calls the Convex control functions.
  const commitOperations = (operations: readonly MidiEditorOperation[]) => {
    const request = { projectId: input.projectId, clipId: input.clipId, operations }

    return local ? commitLocalMidiOperations(request) : commitMidiOperations(cloudControl(input.projectId), request)
  }

  if (local) openLocalControlWorker(input.projectId)

  let pending: MidiEditorOperation[] = []
  let inFlightOperations: MidiEditorOperation[] = []
  let awaitingReconciliation: AwaitingMidiReconciliation | undefined
  let authoritativeMidi: NormalizedLegacyMidiClip | undefined
  let reconciliationQuery: Promise<void> | undefined
  let reconciledInputFingerprint: string | undefined
  let inFlight: Promise<void> | undefined
  let disposed = false
  // The save status counts an edit as unsaved from the moment it shows until it is saved, refused or discarded.
  let endSaving: (() => void) | undefined
  let discarded = false
  let lastError: MidiEditorPersistenceError | undefined

  const reconcile = (midi: NormalizedLegacyMidiClip) => {
    const overlay = awaitingReconciliation

    if (authoritativeMidi && midiFingerprint(authoritativeMidi) === midiFingerprint(midi)) {
      authoritativeMidi = undefined
    }

    if (!overlay) return
    awaitingReconciliation = reconcileAwaitingMidiReconciliation(overlay, midi)
    notifyMidiProjectProjection(input.projectId)

    if (!awaitingReconciliation || local || reconciledInputFingerprint === midiFingerprint(midi) || reconciliationQuery) return
    reconciledInputFingerprint = midiFingerprint(midi)
    const commitRevision = awaitingReconciliation.commitRevision
    reconciliationQuery = cloudControl(input.projectId).snapshotV2().then((canonical) => {
      const canonicalMidi = clipMidi(canonical, input.clipId)
      const current = awaitingReconciliation

      if (!current || current.commitRevision !== commitRevision) return
      const remaining = reconcileAwaitingMidiReconciliation(current, canonicalMidi)

      if (remaining && canonical.project.revision >= commitRevision) {
        authoritativeMidi = canonicalMidi
        awaitingReconciliation = undefined
        notifyMidiProjectProjection(input.projectId)
      }
    }).catch((error) => {
      input.onError?.({ error: asError(error), retryable: true })
    }).finally(() => {
      reconciliationQuery = undefined
      input.onSettled?.()
    })
  }

  const attemptOperations = async (operations: readonly MidiEditorOperation[]): Promise<void> => {
    const result = await commitOperations(operations)

    if (!local) {
      awaitingReconciliation = awaitingReconciliation
        ? {
            commitRevision: result.revision,
            operations: [...awaitingReconciliation.operations, ...operations],
          }
        : createAwaitingMidiReconciliation(operations, result.revision)
      authoritativeMidi = undefined
      reconciledInputFingerprint = undefined
    }

    input.onCommitted?.(result.midi)
    notifyMidiProjectProjection(input.projectId)
  }

  const attempt = async (operations: readonly MidiEditorOperation[]) => {
    try {
      await serializeProjectMidiCommit(input.projectId, () => attemptOperations(operations))
    } catch (error) {
      if (!(error instanceof MidiEditorClipConflictError) && terminalError(error)) {
        lastError = { error: asError(error), retryable: false, operationIds: operations.map(operationId) }
        input.onError?.(lastError)

        return
      }

      throw error
    }
  }

  const flush = async (): Promise<void> => {
    if (inFlight) {
      await inFlight

      return flush()
    }

    if (pending.length === 0) return
    const operations = pending
    pending = []
    inFlightOperations = operations
    inFlight = attempt(operations).catch((error) => {
      if (terminalError(error)) {
        lastError = { error: asError(error), retryable: false }
        input.onError?.(lastError)

        return
      }

      if (!discarded) pending = [...operations, ...pending]
      notifyMidiProjectProjection(input.projectId)
      lastError = { error: asError(error), retryable: true }
      input.onError?.(lastError)
      throw error
    }).finally(() => {
      inFlightOperations = []
      notifyMidiProjectProjection(input.projectId)
      input.onSettled?.()
      inFlight = undefined

      if (pending.length === 0) {
        endSaving?.()
        endSaving = undefined
      }

      if (disposed && pending.length === 0) unregister()
    })
    await inFlight

    if (pending.length > 0) await flush()
  }

  const discard = () => {
    discarded = true
    endSaving?.()
    endSaving = undefined
    pending = []
    inFlightOperations = []
    notifyMidiProjectProjection(input.projectId)
  }

  const pendingOperations = () => [
    ...(awaitingReconciliation?.operations ?? []),
    ...inFlightOperations,
    ...pending,
  ]

  const project = (midi: NormalizedLegacyMidiClip) => authoritativeMidi ?? projectMidiEditorOperations(midi, pendingOperations())

  const unregisterAdapter = registerAdapter(input.projectId, {
    clipId: input.clipId,
    flush,
    discard,
    hasOverlay: () => authoritativeMidi !== undefined || pendingOperations().length > 0,
    project,
  })

  const unregisterLocal = local
    ? registerPendingLocalProjectWriteFlusher('midi', input.projectId, flush)
    : undefined

  const unregister = () => {
    unregisterAdapter()
    unregisterLocal?.()
  }

  return {
    enqueue: (operation: MidiEditorOperation) => {
      discarded = false
      lastError = undefined
      pending = coalesceOperations([...pending, operation])

      if (local) endSaving ??= getLocalEntityWriteQueue(input.projectId).beginOtherWrite()
      notifyMidiProjectProjection(input.projectId)
    },
    reconcile: (midi: NormalizedLegacyMidiClip) => {
      reconcile(midi)
    },
    project,
    pendingOperations,
    error: () => lastError,
    dismissError: () => { lastError = undefined },
    flush,
    settle: flush,
    discard,
    dispose: () => {
      disposed = true
      void flush().catch(input.onError)

      if (!inFlight && pending.length === 0) unregister()
    },
  }
}

// One-shot write for history replay when no MIDI editor is open on the clip.
// A failed replay is discarded before dispose, so it never retries in the background.
export const commitMidiEditorOperations = async (input: {
  projectId: string
  clipId: string
  operations: MidiEditorOperation[]
  // Called before the operations stop being projected, so nothing shows or plays the notes from before in between.
  onCommitted: (midi: NormalizedLegacyMidiClip) => void
}): Promise<void> => {
  let committed = false

  const adapter = createMidiEditorPersistence({
    projectId: input.projectId,
    clipId: input.clipId,
    onCommitted: (midi) => {
      committed = true
      input.onCommitted(midi)
    },
  })

  try {
    for (const operation of input.operations) adapter.enqueue(operation)
    await adapter.flush()
    const failure = adapter.error()

    if (failure) throw failure.error

    if (!committed) throw new Error('MIDI notes were not committed.')
  } catch (error) {
    adapter.discard()
    throw error
  } finally {
    adapter.dispose()
  }
}
