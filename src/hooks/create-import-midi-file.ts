import type { Track } from '@daw-browser/timeline-core/types'
import { frozenEditRefusalMessages } from '@daw-browser/control-core'
import { isLocalId, type ClipCreateSnapshot } from '@daw-browser/shared'
import { buildCreatedClipSelection, createProjectedClips, createProjectedLocalClips, type BatchClipCreateItem } from '~/lib/clip-create'
import { trackColorForClip } from '~/lib/clip-color'
import { isAbortError } from '~/lib/dom-errors'
import { frozenRefusalOf } from '~/lib/freeze/frozen-edit-refusal'
import type { ImportFileOutcome, ImportProjectBinding } from '~/lib/import-summary'
import { buildMidiFileClips } from '~/lib/midi/midi-file-clips'
import { buildMidiFileImportHistoryEntry } from '~/lib/midi/midi-file-history'
import { parseMidiFile } from '~/lib/midi/parse-midi-file'
import { buildSharedClipCreateManyOperation, publishSharedTimelineOperation } from '~/lib/shared-timeline-operations-api'
import type { TimelineClipImportOptions } from './useTimelineClipImport'

type MidiFileImportContext = {
  options: TimelineClipImportOptions
  assertCurrentImport: (binding: ImportProjectBinding) => void
  removeCreatedTrack: (projectId: string, track: Track) => Promise<void>
  resolveClipStartSec: (track: Pick<Track, 'clips'>, desiredStart: number, duration: number) => number
}

type MidiFilePlacement = {
  // The lane the file was dropped on, or the selected track. An instrument lane takes the file's first track.
  laneTrackId?: Track['id']
  desiredStartSec: number
  binding: ImportProjectBinding
}

const isString = (value: unknown): value is string => typeof value === 'string'

const baseName = (fileName: string) => fileName.replace(/\.(mid|midi)$/i, '')

// Imports a Standard MIDI File as MIDI clips: one clip per track that has notes (several for a track over the event cap),
// on the lane it was dropped on and on new instrument tracks below it, as one undo step.
export const createMidiFileImport = (context: MidiFileImportContext) => async (
  file: File,
  placement: MidiFilePlacement,
): Promise<ImportFileOutcome> => {
  const { options, assertCurrentImport } = context
  const { binding } = placement

  const fail = (message: string): ImportFileOutcome => {
    options.notify('MIDI import failed', `${file.name}: ${message}`)

    return { fileName: file.name, status: 'failed', message }
  }

  let plan: ReturnType<typeof buildMidiFileClips>

  try {
    const timeSignature = options.timeSignature()
    plan = buildMidiFileClips({ parsed: parseMidiFile(new Uint8Array(await file.arrayBuffer())), beatsPerBar: timeSignature.numerator * 4 / timeSignature.denominator })
    assertCurrentImport(binding)
  } catch (error) {
    if (isAbortError(error)) return { fileName: file.name, status: 'canceled' }

    return fail(error instanceof Error ? error.message : 'The MIDI file could not be read.')
  }

  if (plan.refused.length > 0) options.notify('MIDI import failed', plan.refused.map((reason) => `${file.name}: ${reason}`).join('\n'))

  if (plan.tracks.length === 0) {
    return plan.refused.length > 0
      ? { fileName: file.name, status: 'failed', message: plan.refused.join('\n') }
      : fail('The MIDI file has no notes.')
  }

  const tracks = options.tracks()
  const laneIndex = tracks.findIndex((track) => track.id === placement.laneTrackId)
  const laneTrack = tracks[laneIndex]
  const lane = laneTrack?.kind === 'instrument' && laneTrack.channelRole !== 'group' && laneTrack.channelRole !== 'return' ? laneTrack : undefined

  if (lane?.freeze) {
    options.notify('MIDI import refused', frozenEditRefusalMessages['windowless-clip'])

    return { fileName: file.name, status: 'skipped', message: frozenEditRefusalMessages['windowless-clip'] }
  }

  const created: Track[] = []

  const rollback = async () => {
    for (const track of created) await context.removeCreatedTrack(binding.projectId, track)
  }

  try {
    for (let index = 0; index < plan.tracks.length - (lane ? 1 : 0); index++) {
      const track = await options.createTimelineTrack(
        { kind: 'instrument', index: laneIndex >= 0 ? laneIndex + 1 + index : undefined },
        { pushHistory: false, select: false },
      )

      if (!track) throw new Error('An instrument track could not be created for this import.')
      created.push(track)
      assertCurrentImport(binding)
    }
  } catch (error) {
    await rollback()

    return isAbortError(error) ? { fileName: file.name, status: 'canceled' } : fail(error instanceof Error ? error.message : 'An instrument track could not be created.')
  }

  const targets = lane ? [lane, ...created] : created
  const secondsPerBeat = 60 / Math.max(1e-6, options.bpm())
  const spanBeats = Math.max(...(plan.tracks[0]?.clips.map((clip) => clip.startBeat + clip.durationBeats) ?? [0]))
  const startSec = context.resolveClipStartSec(lane ?? { clips: [] }, placement.desiredStartSec, spanBeats * secondsPerBeat)
  const multiple = plan.tracks.length > 1

  const items = plan.tracks.flatMap((fileTrack, trackIndex): BatchClipCreateItem[] => {
    const target = targets[trackIndex]

    if (!target) return []
    const title = multiple ? `${baseName(file.name)} - ${fileTrack.name ?? trackIndex + 1}` : baseName(file.name)

    return fileTrack.clips.map((clip, clipIndex): BatchClipCreateItem => ({
      trackId: target.id,
      clip: {
        name: fileTrack.clips.length > 1 ? `${title} ${clipIndex + 1}` : title,
        startSec: startSec + clip.startBeat * secondsPerBeat,
        duration: clip.durationBeats * secondsPerBeat,
        color: trackColorForClip(target.color),
        midi: { wave: 'sine', notes: clip.notes },
      } satisfies ClipCreateSnapshot,
    }))
  })

  const projectId = binding.projectId
  const userId = options.userId()
  const local = isLocalId('project', projectId)

  if (!local && !userId) {
    await rollback()

    return fail('Sign in to import MIDI into a shared project.')
  }

  try {
    const basisTempoBpm = options.bpm()
    // With the created tracks in it, and read before the clips are saved: another project may be open afterwards.
    const tracksWithTargets = options.tracks()

    const result = userId && !local
      ? await createProjectedClips({
        projectId,
        items,
        basisTempoBpm,
        createMany: async (payloads, operationId) => {
          const answer = await publishSharedTimelineOperation(projectId, buildSharedClipCreateManyOperation({ items: payloads }, operationId))

          return Array.isArray(answer) ? answer.map((item) => isString(item) ? item : null) : []
        },
        insertLocalClip: options.insertLocalClip,
        audioBufferCache: options.clipBuffers.writer,
        grantClipWrites: (clipIds, scope) => { for (const clipId of clipIds) options.grantClipWrite?.(clipId, scope) },
        grantScope: { projectId, userId },
      })
      : await createProjectedLocalClips({
        projectId,
        items,
        insertLocalClip: options.insertLocalClip,
        removeLocalClips: options.removeLocalClips,
        audioBufferCache: options.clipBuffers.writer,
        canProject: () => options.projectId() === projectId && options.mountedProjectGeneration() === binding.mountedProjectGeneration,
      })

    if (result.length === 0) {
      await rollback()

      return { fileName: file.name, status: 'canceled' }
    }

    const selection = buildCreatedClipSelection(result)

    if (selection) options.selection.selectClipGroup(selection)

    const entry = buildMidiFileImportHistoryEntry({
      projectId,
      tracks: tracksWithTargets,
      newTrackIds: new Set(created.map((track) => track.id)),
      items: result,
      basisTempoBpm: userId && !local ? basisTempoBpm : undefined,
    })

    options.historyPush(entry)

    return { fileName: file.name, status: 'created', clipId: result[0]?.clipId }
  } catch (error) {
    await rollback()
    const refusal = error instanceof Error ? frozenRefusalOf(error) : undefined

    if (refusal) {
      options.notify('MIDI import refused', refusal)

      return { fileName: file.name, status: 'skipped', message: refusal }
    }

    return fail(error instanceof Error ? error.message : 'The MIDI clips could not be saved.')
  }
}
