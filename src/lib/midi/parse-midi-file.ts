export const midiImportExtensions = ['.mid', '.midi']

const midiMimeTypes = new Set(['audio/midi', 'audio/x-midi', 'audio/mid'])

export const isMidiFile = (file: File) => {
  const name = file.name.toLowerCase()

  return midiImportExtensions.some((extension) => name.endsWith(extension)) || midiMimeTypes.has(file.type)
}

export class MidiFileError extends Error {}

export type ParsedMidiNote = {
  tick: number
  durationTicks: number
  pitch: number
  // 0..1, from the note-on velocity.
  velocity: number
}

export type ParsedMidiFile = {
  ppq: number
  tracks: { name?: string; notes: ParsedMidiNote[] }[]
}

type Cursor = { view: DataView; pos: number }

const need = (cursor: Cursor, count: number, end: number) => {
  if (cursor.pos + count > end) throw new MidiFileError('The MIDI file is truncated.')
}

const readByte = (cursor: Cursor, end: number) => {
  need(cursor, 1, end)

  return cursor.view.getUint8(cursor.pos++)
}

const readVlq = (cursor: Cursor, end: number) => {
  let value = 0

  for (let count = 0; count < 4; count++) {
    const byte = readByte(cursor, end)
    value = value * 128 + (byte & 0x7f)

    if (byte < 0x80) return value
  }

  throw new MidiFileError('The MIDI file has an invalid delta time.')
}

const chunkId = (view: DataView, pos: number) => String.fromCharCode(view.getUint8(pos), view.getUint8(pos + 1), view.getUint8(pos + 2), view.getUint8(pos + 3))

// Tempo and time signature metas are skipped on purpose: notes are placed by beats (ticks / ppq), never by seconds.
// Channel and program are not read either: the import keeps pitch, timing and velocity only.
const parseTrack = (view: DataView, start: number, end: number) => {
  const cursor: Cursor = { view, pos: start }
  const notes: ParsedMidiNote[] = []
  const open = new Map<number, { tick: number; velocity: number }[]>()
  let name: string | undefined
  let tick = 0
  let status = 0

  const close = (pitch: number, at: number) => {
    const started = open.get(pitch)?.shift()

    if (started) notes.push({ tick: started.tick, durationTicks: Math.max(1, at - started.tick), pitch, velocity: started.velocity })
  }

  while (cursor.pos < end) {
    tick += readVlq(cursor, end)
    const first = view.getUint8(cursor.pos)

    if (first === 0xff) {
      cursor.pos += 1
      const type = readByte(cursor, end)
      const length = readVlq(cursor, end)
      need(cursor, length, end)

      if (type === 0x2f) break

      if (type === 0x03 && name === undefined) name = new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset + cursor.pos, length)).trim() || undefined
      cursor.pos += length
      status = 0
      continue
    }

    if (first === 0xf0 || first === 0xf7) {
      cursor.pos += 1
      const length = readVlq(cursor, end)
      need(cursor, length, end)
      cursor.pos += length
      status = 0
      continue
    }

    if (first >= 0x80) {
      if (first >= 0xf0) throw new MidiFileError('The MIDI file has an unsupported event.')
      status = first
      cursor.pos += 1
    } else if (status === 0) {
      throw new MidiFileError('The MIDI file has a data byte without a status.')
    }

    const kind = status >> 4
    const data1 = readByte(cursor, end)
    const data2 = kind === 0xc || kind === 0xd ? 0 : readByte(cursor, end)

    if (kind === 0x9 && data2 > 0) {
      open.set(data1, [...(open.get(data1) ?? []), { tick, velocity: data2 / 127 }])
    } else if (kind === 0x8 || kind === 0x9) {
      close(data1, tick)
    }
  }

  // A note with no note-off ends with the track.
  for (const pitch of open.keys()) {
    while ((open.get(pitch)?.length ?? 0) > 0) close(pitch, tick)
  }

  return { name, notes: notes.toSorted((left, right) => left.tick - right.tick || left.pitch - right.pitch) }
}

export const parseMidiFile = (bytes: Uint8Array): ParsedMidiFile => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  if (bytes.byteLength < 14 || chunkId(view, 0) !== 'MThd') throw new MidiFileError('This is not a Standard MIDI File.')
  const headerLength = view.getUint32(4)
  const division = view.getUint16(12)

  if (division & 0x8000) throw new MidiFileError('SMPTE time division is not supported.')

  if (division === 0) throw new MidiFileError('The MIDI file has no time division.')
  const tracks: ParsedMidiFile['tracks'] = []
  let pos = 8 + headerLength

  while (pos + 8 <= bytes.byteLength) {
    const id = chunkId(view, pos)
    const length = view.getUint32(pos + 4)
    const bodyStart = pos + 8

    if (bodyStart + length > bytes.byteLength) throw new MidiFileError('The MIDI file is truncated.')

    if (id === 'MTrk') tracks.push(parseTrack(view, bodyStart, bodyStart + length))
    pos = bodyStart + length
  }

  if (tracks.length === 0) throw new MidiFileError('The MIDI file has no tracks.')

  return { ppq: division, tracks }
}
