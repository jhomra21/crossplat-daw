import { expect, test } from 'bun:test'

import { decodeAudioPages } from './media-pages'

const sampleRate = 48_000
const frames = sampleRate * 30

const wave = () => {
  const bytes = new Uint8Array(44 + frames * 2)
  const view = new DataView(bytes.buffer)
  const ascii = (offset: number, value: string) => bytes.set(new TextEncoder().encode(value), offset)

  ascii(0, 'RIFF')
  view.setUint32(4, bytes.byteLength - 8, true)
  ascii(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, frames * 2, true)

  return bytes
}

// A waveform tile needs a few thousand frames from the middle of a file; the default network profile reads at least 0.5 MiB for
// every new input, the sparse profile only the range it needs plus its padding.
const bytesReadForTile = async (blobReadAhead: 'sparse' | undefined) => {
  const read: number[] = []
  const arrayBuffer = Blob.prototype.arrayBuffer

  Blob.prototype.arrayBuffer = function (this: Blob) {
    read.push(this.size)

    return arrayBuffer.call(this)
  }

  try {
    const tile = { startFrame: 20 * sampleRate, endFrame: 20 * sampleRate + 4096, startSec: 20, endSec: 20 + 4096 / sampleRate }
    let decoded = 0

    for await (const page of decodeAudioPages(new File([wave()], 'tile.wav', { type: 'audio/wav' }), { ...tile, blobReadAhead })) decoded += page.frameCount

    expect(decoded).toBe(4096)
  } finally {
    Blob.prototype.arrayBuffer = arrayBuffer
  }

  return read.reduce((sum, size) => sum + size, 0)
}

test('a sparse read of a short tile reads at most a third of what the default read-ahead reads', async () => {
  const sequential = await bytesReadForTile(undefined)
  const sparse = await bytesReadForTile('sparse')

  expect(sequential).toBeGreaterThanOrEqual(512 * 1024)
  expect(sparse).toBeLessThanOrEqual(sequential / 3)
})
