import { expect, test } from 'bun:test'
import { MAX_MIDI_PERFORMANCE_EVENTS, midiClipSchema } from '@daw-browser/shared'
import { smf, smfTrack, type SmfEvent } from '~/test-support/smf'
import { buildMidiFileClips } from './midi-file-clips'
import { MidiFileError, parseMidiFile } from './parse-midi-file'

const note = (delta: number, pitch: number, length: number, velocity = 100): SmfEvent[] => [
  { delta, on: pitch, velocity },
  { delta: length, off: pitch },
]

test('reads notes by ticks with velocity, note-on velocity 0 as note-off, and ignores tempo meta', () => {
  const parsed = parseMidiFile(smf({
    format: 0,
    ppq: 96,
    tracks: [smfTrack([{ delta: 0, tempo: 300000 }, { delta: 0, on: 60, velocity: 127 }, { delta: 96, zero: 60 }, ...note(48, 64, 24, 64)], 'Lead')],
  }))

  expect(parsed.ppq).toBe(96)
  expect(parsed.tracks).toEqual([{
    name: 'Lead',
    notes: [
      { tick: 0, durationTicks: 96, pitch: 60, velocity: 1 },
      { tick: 144, durationTicks: 24, pitch: 64, velocity: 64 / 127 },
    ],
  }])
})

test('applies running status across channel events', () => {
  const parsed = parseMidiFile(smf({
    tracks: [smfTrack([{ delta: 0, on: 60 }, { delta: 10, running: [60, 0] }, { delta: 0, running: [62, 90] }, { delta: 20, running: [62, 0] }])],
  }))

  expect(parsed.tracks[0]?.notes).toEqual([
    { tick: 0, durationTicks: 10, pitch: 60, velocity: 100 / 127 },
    { tick: 10, durationTicks: 20, pitch: 62, velocity: 90 / 127 },
  ])
})

test('closes an unterminated note at the end of the track and matches overlapping same-pitch notes first in, first out', () => {
  const parsed = parseMidiFile(smf({
    tracks: [smfTrack([{ delta: 0, on: 60 }, { delta: 10, on: 60 }, { delta: 10, off: 60 }, { delta: 10, off: 60 }, { delta: 0, on: 61 }, { delta: 40, raw: [0xb0, 7, 100] }])],
  }))

  const notes = parsed.tracks[0]?.notes

  expect(notes?.map((item) => [item.tick, item.durationTicks, item.pitch])).toEqual([[0, 20, 60], [10, 20, 60], [30, 40, 61]])
})

test('skips sysex, unknown chunks and non-note channel events, and keeps tracks without notes', () => {
  const bytes = smf({
    tracks: [smfTrack([{ delta: 0, raw: [0xf0, 3, 1, 2, 0xf7] }, { delta: 0, raw: [0xc0, 5] }, { delta: 0, raw: [0xe0, 0, 64] }, ...note(0, 60, 10)]), smfTrack([])],
  })

  const unknown = new Uint8Array([...bytes, ...new TextEncoder().encode('XFIH'), 0, 0, 0, 2, 1, 2])
  const parsed = parseMidiFile(unknown)

  expect(parsed.tracks.map((track) => track.notes.length)).toEqual([1, 0])
})

test('refuses files that are not usable with a message', () => {
  const cases: Array<[string, Uint8Array, RegExp]> = [
    ['random bytes', new TextEncoder().encode('this is not a midi file at all'), /not a Standard MIDI File/],
    ['empty', new Uint8Array(), /not a Standard MIDI File/],
    ['SMPTE division', smf({ division: 0xe728, tracks: [smfTrack(note(0, 60, 10))] }), /SMPTE/],
    ['truncated track', smf({ tracks: [smfTrack(note(0, 60, 10))] }).slice(0, -6), /truncated/],
    ['no tracks', smf({ tracks: [] }), /no tracks/],
  ]

  for (const [, bytes, message] of cases) {
    expect(() => parseMidiFile(bytes)).toThrow(MidiFileError)
    expect(() => parseMidiFile(bytes)).toThrow(message)
  }
})

const build = (events: SmfEvent[][], ppq = 480, beatsPerBar = 4) =>
  buildMidiFileClips({ parsed: parseMidiFile(smf({ ppq, tracks: events.map((track) => smfTrack(track)) })), beatsPerBar })

test('maps ticks to beats, keeps leading silence, and rounds the clip up to the bar', () => {
  const { tracks, refused } = build([[...note(480, 60, 240), ...note(0, 62, 480 * 4)]])

  expect(refused).toEqual([])
  expect(tracks).toHaveLength(1)
  const [clip] = tracks[0]?.clips ?? []

  expect(clip?.startBeat).toBe(0)
  expect(clip?.durationBeats).toBe(8)
  expect(clip?.notes.map(({ beat, length, pitch }) => [beat, length, pitch])).toEqual([[1, 0.5, 60], [1.5, 4, 62]])
  expect(midiClipSchema.safeParse({ wave: 'sine', notes: clip?.notes }).success).toBe(true)
})

test('gives the same beats at 96 and 480 ticks per beat', () => {
  const at = (ppq: number) => build([note(ppq, 60, ppq / 2)], ppq).tracks[0]?.clips[0]?.notes.map(({ beat, length }) => [beat, length])

  expect(at(96)).toEqual(at(480))
})

test('makes one entry per track that has notes and skips empty tracks', () => {
  const { tracks } = build([[], note(0, 60, 480), [], note(0, 64, 480)])

  expect(tracks).toHaveLength(2)
})

test('uses at least one bar and a minimum length for zero-length notes', () => {
  const { tracks } = build([[{ delta: 0, on: 60 }, { delta: 0, off: 60 }]])
  const [clip] = tracks[0]?.clips ?? []

  expect(clip?.durationBeats).toBe(4)
  expect(clip?.notes[0]?.length).toBeGreaterThan(0)
})

type Placed = [tick: number, pitch: number, length: number]

// Absolute-tick notes to delta-timed events, offs before ons at the same tick.
const placed = (notes: Placed[]): SmfEvent[] => {
  const edges = notes.flatMap(([tick, pitch, length]) => [
    { tick, order: 1, event: { on: pitch } },
    { tick: tick + length, order: 0, event: { off: pitch } },
  ]).sort((left, right) => left.tick - right.tick || left.order - right.order)

  return edges.map((edge, index) => ({ delta: edge.tick - (edges[index - 1]?.tick ?? 0), ...edge.event }))
}

const dense = (notesPerBar: number, bars: number): Placed[] => {
  const spacing = 1920 / notesPerBar

  return Array.from({ length: notesPerBar * bars }, (_, index): Placed => [index * spacing, 40 + (index % 40), spacing / 2])
}

test('splits a track over the event cap into back-to-back clips at bar lines, each within the cap and no note lost', () => {
  const { tracks, refused } = build([placed(dense(96, 12))])
  const clips = tracks[0]?.clips ?? []

  expect(refused).toEqual([])
  expect(clips.length).toBeGreaterThan(1)
  expect(clips.reduce((total, clip) => total + clip.notes.length, 0)).toBe(1152)

  for (const [index, clip] of clips.entries()) {
    expect(clip.notes.length).toBeLessThanOrEqual(MAX_MIDI_PERFORMANCE_EVENTS)
    expect(clip.startBeat % 4).toBe(0)
    expect(clip.durationBeats % 4).toBe(0)

    if (index > 0) expect(clip.startBeat).toBe((clips[index - 1]?.startBeat ?? 0) + (clips[index - 1]?.durationBeats ?? 0))

    for (const item of clip.notes) expect(item.beat + item.length).toBeLessThanOrEqual(clip.durationBeats)
  }
})

test('keeps a note whole in the clip where it starts by ending that clip at the next bar after the note', () => {
  // Bar 0 holds 499 short notes and a long one that sounds into bar 2, then 10 notes sit in bar 3, the first free cut: 510 events in all.
  const long: Placed = [0, 30, 1920 * 2 + 240]
  const shorts = Array.from({ length: 499 }, (_, index): Placed => [10 + index * 3, 40 + (index % 40), 2])
  const bar3 = Array.from({ length: 10 }, (_, index): Placed => [1920 * 3 + index * 20, 70, 5])
  const { tracks } = build([placed([long, ...shorts, ...bar3])])
  const clips = tracks[0]?.clips ?? []
  const first = clips[0]

  expect(first?.durationBeats).toBe(12)
  expect(first?.notes.some((item) => item.pitch === 30 && item.length === 8.5)).toBe(true)
  expect(clips.reduce((total, clip) => total + clip.notes.length, 0)).toBe(510)
  expect(clips.every((clip) => clip.notes.length <= MAX_MIDI_PERFORMANCE_EVENTS)).toBe(true)
})

test('refuses only the track that has a bar over the cap and imports the rest', () => {
  const { tracks, refused } = build([placed(dense(960, 1)), note(0, 60, 480)])

  expect(tracks).toHaveLength(1)
  expect(refused).toHaveLength(1)
  expect(refused[0]).toContain('500')
})
