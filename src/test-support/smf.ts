// Builds Standard MIDI File bytes for tests: smf({ ppq, tracks }) where each track is a list of events.
const vlq = (value: number) => {
  const bytes = [value & 0x7f]

  for (let rest = value >> 7; rest > 0; rest >>= 7) bytes.unshift((rest & 0x7f) | 0x80)

  return bytes
}

const u32 = (value: number) => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]
const u16 = (value: number) => [value >> 8, value & 255]
const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0))

export type SmfEvent =
  | { delta: number; on: number; velocity?: number; channel?: number }
  | { delta: number; off: number; channel?: number }
  // A note-on with velocity 0, the other way to end a note.
  | { delta: number; zero: number; channel?: number }
  // Same status as the previous event: no status byte is written.
  | { delta: number; running: [number, number] }
  | { delta: number; tempo: number }
  | { delta: number; raw: number[] }

const eventBytes = (event: SmfEvent): number[] => {
  const channel = 'channel' in event ? (event.channel ?? 0) : 0

  if ('on' in event) return [...vlq(event.delta), 0x90 | channel, event.on, event.velocity ?? 100]

  if ('off' in event) return [...vlq(event.delta), 0x80 | channel, event.off, 64]

  if ('zero' in event) return [...vlq(event.delta), 0x90 | channel, event.zero, 0]

  if ('running' in event) return [...vlq(event.delta), ...event.running]

  if ('tempo' in event) return [...vlq(event.delta), 0xff, 0x51, 3, event.tempo >> 16, (event.tempo >> 8) & 255, event.tempo & 255]

  return [...vlq(event.delta), ...event.raw]
}

export const smfTrack = (events: SmfEvent[], name?: string) => [
  ...(name ? [0, 0xff, 0x03, name.length, ...ascii(name)] : []),
  ...events.flatMap(eventBytes),
  0, 0xff, 0x2f, 0,
]

export const smf = (input: { format?: number; ppq?: number; division?: number; tracks: number[][] }) => {
  const division = input.division ?? input.ppq ?? 480

  return new Uint8Array([
    ...ascii('MThd'), ...u32(6), ...u16(input.format ?? 1), ...u16(input.tracks.length), ...u16(division),
    ...input.tracks.flatMap((track) => [...ascii('MTrk'), ...u32(track.length), ...track]),
  ])
}
