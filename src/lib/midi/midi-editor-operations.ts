import type { controlCommitResultSchemaV1, ControlActionV1, ProjectSnapshotV2 } from '@daw-browser/control'
import { normalizeLegacyMidiClip, type JsonValue, type NormalizedLegacyMidiClip } from '@daw-browser/shared'
import { serializeJsonValue } from '~/lib/json'
import { z } from 'zod'

export type MidiEditorNote = NormalizedLegacyMidiClip['notes'][number] & { id: string; channel: number }

export type MidiEditorOperation =
  | { kind: 'insert'; note: MidiEditorNote }
  | { kind: 'update'; id: string; changes: Partial<Pick<MidiEditorNote, 'beat' | 'length' | 'pitch' | 'velocity' | 'channel'>> }
  | { kind: 'delete'; id: string }
  | { kind: 'set-input-channel'; inputChannel: number | undefined }

export class MidiEditorConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MidiEditorConflictError'
  }
}

export class MidiEditorClipConflictError extends MidiEditorConflictError {}

export const sameNote = (left: MidiEditorNote, right: MidiEditorNote) => (
  left.id === right.id
  && left.beat === right.beat
  && left.length === right.length
  && left.pitch === right.pitch
  && left.velocity === right.velocity
  && left.channel === right.channel
)

export const applyMidiEditorOperations = (
  midi: NormalizedLegacyMidiClip,
  operations: readonly MidiEditorOperation[],
): NormalizedLegacyMidiClip => {
  let notes = midi.notes.map((note) => ({ ...note, channel: note.channel ?? 1 }))

  for (const operation of operations) {
    if (operation.kind === 'set-input-channel') {
      midi = { ...midi, ...(operation.inputChannel === undefined ? { inputChannel: undefined } : { inputChannel: operation.inputChannel }) }
      continue
    }

    if (operation.kind === 'insert') {
      const index = notes.findIndex((note) => note.id === operation.note.id)

      if (index < 0) {
        notes.push(operation.note)
      } else if (!sameNote({ ...notes[index]!, id: notes[index]!.id ?? operation.note.id }, operation.note)) {
        throw new MidiEditorConflictError(`MIDI note "${operation.note.id}" already exists with different values.`)
      }

      continue
    }

    const index = notes.findIndex((note) => note.id === operation.id)

    if (operation.kind === 'delete') {
      if (index >= 0) notes = notes.filter((note) => note.id !== operation.id)
      continue
    }

    if (index < 0) {
      throw new MidiEditorConflictError(`MIDI note "${operation.id}" was removed remotely.`)
    }

    notes = notes.map((note) => note.id === operation.id ? { ...note, ...operation.changes } : note)
  }

  return { ...midi, notes }
}

const commitAction = (clipId: string, midi: NormalizedLegacyMidiClip): ControlActionV1 => ({
  kind: 'clip.midi.set',
  clip: { source: 'persisted', id: clipId },
  wave: midi.wave,
  gain: midi.gain,
  notes: midi.notes,
  inputChannel: midi.inputChannel ?? null,
  cc: midi.cc.length === 0 ? undefined : midi.cc,
  pitchBends: midi.pitchBends.length === 0 ? undefined : midi.pitchBends,
  channelPressure: midi.channelPressure.length === 0 ? undefined : midi.channelPressure,
  polyPressure: midi.polyPressure.length === 0 ? undefined : midi.polyPressure,
  mappings: midi.mappings,
})

const codedErrorSchema = z.object({ code: z.string() })
const nestedCodedErrorSchema = z.object({ data: codedErrorSchema })

export const errorCode = (cause: unknown) => {
  const direct = codedErrorSchema.safeParse(cause)

  if (direct.success) return direct.data.code
  const nested = nestedCodedErrorSchema.safeParse(cause)

  return nested.success ? nested.data.data.code : undefined
}

export const clipMidi = (snapshot: ProjectSnapshotV2, clipId: string) => {
  const clip = snapshot.clips.find((entry) => entry.id === clipId)

  if (!clip) throw new MidiEditorClipConflictError('The MIDI clip was removed remotely.')

  if (!('midi' in clip) || clip.midi === undefined) throw new MidiEditorClipConflictError('The MIDI clip is no longer editable.')

  return normalizeLegacyMidiClip(clip.midi)
}

type MidiControlSurface = {
  snapshotV2: () => Promise<ProjectSnapshotV2>
  commit: (request: JsonValue) => Promise<ReturnType<typeof controlCommitResultSchemaV1.parse>>
}

export type MidiOperationsCommit = { midi: NormalizedLegacyMidiClip; revision: number }

// Every operation names the state it leaves its note in, so running the same ones again after an unknown outcome is safe.
export const commitMidiOperations = async (
  control: MidiControlSurface,
  input: { projectId: string; clipId: string; operations: readonly MidiEditorOperation[] },
  retriedConflict = false,
): Promise<MidiOperationsCommit> => {
  const base = await control.snapshotV2()
  // Committed operations remain a visual overlay while subscriptions catch up.
  // Reapplying them to this fresh write snapshot would overwrite collaborators.
  const midi = applyMidiEditorOperations(clipMidi(base, input.clipId), input.operations)

  const request = serializeJsonValue({
    version: 'v1' as const,
    projectId: input.projectId,
    expectedRevision: base.project.revision,
    idempotencyKey: `midi-editor-${crypto.randomUUID()}`,
    actions: [commitAction(input.clipId, midi)],
  })

  try {
    const result = await control.commit(request).catch(async (error) => {
      if (errorCode(error) !== undefined) throw error

      return control.commit(request)
    })

    return { midi, revision: result.revision }
  } catch (error) {
    if (errorCode(error) === 'revision-conflict' && !retriedConflict) return commitMidiOperations(control, input, true)
    throw error
  }
}
