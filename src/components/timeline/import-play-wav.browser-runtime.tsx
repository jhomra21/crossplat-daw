import { importThenPlay } from '~/components/timeline/import-play-rig'

const rate = 44100
const frames = rate * 8
const bytes = new Uint8Array(44 + frames * 2)
const view = new DataView(bytes.buffer)
const text = (offset: number, value: string) => [...value].forEach((character, index) => view.setUint8(offset + index, character.charCodeAt(0)))

for (const [offset, tag] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']] as const) text(offset, tag)

// [byte offset, byte width, value] of the numeric header fields of a mono 16-bit PCM file.
const header = [[4, 4, 36 + frames * 2], [16, 4, 16], [20, 2, 1], [22, 2, 1], [24, 4, rate], [28, 4, rate * 2], [32, 2, 2], [34, 2, 16], [40, 4, frames * 2]]

for (const [offset, width, value] of header) {
  if (width === 4) view.setUint32(offset, value, true)
  else view.setUint16(offset, value, true)
}

for (let frame = 0; frame < frames; frame += 1) view.setInt16(44 + frame * 2, Math.round(Math.sin(frame * 2 * Math.PI * 330 / rate) * 8000), true)

importThenPlay(new File([bytes], 'tone8.wav', { type: 'audio/wav' }))
  .catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
