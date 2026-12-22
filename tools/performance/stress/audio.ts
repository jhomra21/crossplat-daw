// Deterministic audio generated at run time from the seed. Nothing here is ever written into the repository.
import { createRandom } from "./random"

export type AssetRecipe = { readonly kind: "tone" | "pluck" | "pad" | "drums" | "noise"; readonly hz: number; readonly seed: number }

export type AudioSource = { readonly sampleRate: number; readonly channelCount: 1 | 2; readonly durationSec: number; readonly recipe: AssetRecipe }

const tau = Math.PI * 2

// A cheap deterministic noise value in -1..1 for an integer position.
const noise = (position: number, seed: number) => {
  let value = (Math.imul(position | 0, 0x45d9f3b) ^ Math.imul(seed | 0, 0x119de1f3)) >>> 0
  value = Math.imul(value ^ (value >>> 16), 0x45d9f3b) >>> 0

  return ((value ^ (value >>> 16)) >>> 0) / 2_147_483_648 - 1
}

// Every recipe peaks below 0.5 (-6 dBFS) and sits near 0.1 RMS, so the mix's gain staging can be computed from the track count alone.
const sampleAt = (recipe: AssetRecipe, timeSec: number, frame: number, channel: number) => {
  const phaseShift = channel * 0.3

  switch (recipe.kind) {
    case "tone": {
      const tremolo = 0.7 + 0.3 * Math.sin(tau * 0.25 * timeSec)

      return tremolo * (0.12 * Math.sin(tau * recipe.hz * timeSec + phaseShift) + 0.08 * Math.sin(tau * recipe.hz * 2 * timeSec) + 0.05 * Math.sin(tau * recipe.hz * 3 * timeSec + phaseShift))
    }

    case "pluck": {
      const age = timeSec % 0.5

      return 0.35 * Math.exp(-age * 7) * (Math.sin(tau * recipe.hz * timeSec + phaseShift) + 0.4 * Math.sin(tau * recipe.hz * 2 * timeSec))
    }

    case "pad":
      return 0.09 * (Math.sin(tau * recipe.hz * timeSec + phaseShift) + Math.sin(tau * recipe.hz * 1.005 * timeSec) + Math.sin(tau * recipe.hz * 0.995 * timeSec + 1))

    case "drums": {
      const beat = timeSec % 0.5
      const kick = 0.45 * Math.exp(-beat * 18) * Math.sin(tau * (50 + 120 * Math.exp(-beat * 40)) * beat)
      const hat = 0.12 * Math.exp(-(timeSec % 0.25) * 60) * noise(frame, recipe.seed + channel)

      return kick + hat
    }

    case "noise":
      return 0.14 * noise(frame, recipe.seed + channel) * (0.6 + 0.4 * Math.sin(tau * 0.5 * timeSec))
  }
}

export const frameCount = (source: AudioSource) => Math.round(source.sampleRate * source.durationSec)

// 16-bit PCM WAV: header plus 2 bytes per sample and channel.
export const wavBytes = (source: AudioSource) => 44 + frameCount(source) * source.channelCount * 2

const pageFrames = 16_384

const header = (source: AudioSource) => {
  const bytes = new Uint8Array(44)
  const view = new DataView(bytes.buffer)
  const dataBytes = wavBytes(source) - 44

  const text = (offset: number, value: string) => {
    for (let index = 0; index < 4; index += 1) bytes[offset + index] = value.charCodeAt(index)
  }

  text(0, "RIFF")
  view.setUint32(4, 36 + dataBytes, true)
  text(8, "WAVE")
  text(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, source.channelCount, true)
  view.setUint32(24, source.sampleRate, true)
  view.setUint32(28, source.sampleRate * source.channelCount * 2, true)
  view.setUint16(32, source.channelCount * 2, true)
  view.setUint16(34, 16, true)
  text(36, "data")
  view.setUint32(40, dataBytes, true)

  return bytes
}

// Yields the header, then one page of samples at a time; never holds more than one page.
export function* wavPieces(source: AudioSource): Generator<Uint8Array<ArrayBuffer>> {
  yield header(source)
  const total = frameCount(source)

  for (let start = 0; start < total; start += pageFrames) {
    const frames = Math.min(pageFrames, total - start)
    const samples = new Int16Array(frames * source.channelCount)

    for (let frame = 0; frame < frames; frame += 1) {
      for (let channel = 0; channel < source.channelCount; channel += 1) {
        const value = sampleAt(source.recipe, (start + frame) / source.sampleRate, start + frame, channel)
        samples[frame * source.channelCount + channel] = Math.round(Math.max(-1, Math.min(1, value)) * 32_767)
      }
    }

    yield new Uint8Array(samples.buffer)
  }
}

export const recipeFor = (index: number, seed: number): AssetRecipe => {
  const random = createRandom(seed + index)
  const kinds = ["tone", "pluck", "pad", "drums", "noise"] as const

  return { kind: kinds[index % kinds.length] ?? "tone", hz: random.pick([110, 146.83, 196, 220, 261.63, 329.63, 440]), seed: seed + index * 7919 }
}
