import { MAX_MIDI_PERFORMANCE_EVENTS, type MidiNote } from '@daw-browser/shared'
import type { ParsedMidiFile } from './parse-midi-file'

export type MidiFileClip = {
  // Whole bars from the start of the file, in beats.
  startBeat: number
  durationBeats: number
  // Beats are relative to the clip start.
  notes: MidiNote[]
}

export type MidiFileTrack = {
  name?: string
  clips: MidiFileClip[]
}

const EPSILON = 1e-9

type BeatNote = { beat: number; length: number; pitch: number; velocity: number }

// A cut is only allowed on a bar line no earlier note sounds across: playback ends a note at its clip's end, so a cut
// through a note would shorten it. A note that spans the line keeps its clip open to the next bar line after it ends.
const splitIntoBars = (notes: readonly BeatNote[], beatsPerBar: number) => {
  const endBar = Math.max(1, Math.ceil(Math.max(...notes.map((note) => note.beat + note.length)) / beatsPerBar - EPSILON))
  const startedBefore = Array.from({ length: endBar + 1 }, () => 0)
  const lastEnd = Array.from({ length: endBar + 1 }, () => 0)

  for (const note of notes) {
    for (let bar = Math.floor(note.beat / beatsPerBar + EPSILON) + 1; bar <= endBar; bar++) {
      startedBefore[bar] = (startedBefore[bar] ?? 0) + 1
      lastEnd[bar] = Math.max(lastEnd[bar] ?? 0, note.beat + note.length)
    }
  }

  const bars: Array<[from: number, to: number]> = []
  let from = 0

  while (from < endBar) {
    const countAt = (bar: number) => (startedBefore[bar] ?? 0) - (startedBefore[from] ?? 0)

    if (countAt(endBar) <= MAX_MIDI_PERFORMANCE_EVENTS) {
      bars.push([from, endBar])
      break
    }

    let cut = -1

    for (let bar = from + 1; bar < endBar && countAt(bar) <= MAX_MIDI_PERFORMANCE_EVENTS; bar++) {
      if ((lastEnd[bar] ?? 0) <= bar * beatsPerBar + EPSILON) cut = bar
    }

    if (cut < 0) return { refusedFromBar: from + 1 }
    bars.push([from, cut])
    from = cut
  }

  return { bars }
}

export const buildMidiFileClips = (input: { parsed: ParsedMidiFile; beatsPerBar: number }) => {
  const { parsed, beatsPerBar } = input
  const tracks: MidiFileTrack[] = []
  const refused: string[] = []

  for (const [index, track] of parsed.tracks.entries()) {
    const notes = track.notes.map((note) => ({
      beat: note.tick / parsed.ppq,
      length: note.durationTicks / parsed.ppq,
      pitch: note.pitch,
      velocity: note.velocity,
    }))

    if (notes.length === 0) continue
    const split = splitIntoBars(notes, beatsPerBar)

    if (!split.bars) {
      refused.push(`${track.name ?? `Track ${index + 1}`}: bar ${split.refusedFromBar} onward holds more than ${MAX_MIDI_PERFORMANCE_EVENTS} notes that cannot be split at a bar line.`)
      continue
    }

    tracks.push({
      name: track.name,
      clips: split.bars.map(([from, to]) => ({
        startBeat: from * beatsPerBar,
        durationBeats: (to - from) * beatsPerBar,
        notes: notes
          .filter((note) => note.beat >= from * beatsPerBar - EPSILON && note.beat < to * beatsPerBar - EPSILON)
          .map((note) => ({ id: crypto.randomUUID(), ...note, beat: note.beat - from * beatsPerBar })),
      })),
    })
  }

  return { tracks, refused }
}
