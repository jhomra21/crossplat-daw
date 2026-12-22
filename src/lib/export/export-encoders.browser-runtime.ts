import { Input, ALL_FORMATS, BlobSource } from 'mediabunny'
import { encodeAudioChunks } from '@daw-browser/audio-engine/export-mixdown'
import { getSupportedExportAudioFormats } from '@daw-browser/audio-engine/export-audio-support'
import { exportAudioFormats } from '@daw-browser/shared'

// Real Chromium: every export format goes through the export encoder and comes back as audio that decodes to what went in.
const sampleRate = 44100
const frames = sampleRate * 3 / 2
const maxLagFrames = 3000
const correlationWindowFrames = 20000

const tone = (hz: number) => Float32Array.from({ length: frames }, (_, frame) => 0.5 * Math.sin(2 * Math.PI * hz * frame / sampleRate))
const source = new AudioBuffer({ numberOfChannels: 2, length: frames, sampleRate })

for (const [channel, hz] of [440, 660].entries()) source.copyToChannel(tone(hz), channel)

// Normalised cross-correlation at the best lag: lossy and lossless decoders may shift the signal by the encoder delay.
const bestCorrelation = (reference: Float32Array, decoded: Float32Array) => {
  let best = -1

  for (let lag = -maxLagFrames; lag <= maxLagFrames; lag += 1) {
    let dot = 0
    let referenceEnergy = 0
    let decodedEnergy = 0

    for (let frame = maxLagFrames; frame < maxLagFrames + correlationWindowFrames; frame += 1) {
      const a = reference[frame] ?? 0
      const b = decoded[frame + lag] ?? 0

      dot += a * b
      referenceEnergy += a * a
      decodedEnergy += b * b
    }

    best = Math.max(best, dot / Math.sqrt(referenceEnergy * decodedEnergy || 1))
  }

  return best
}

const noChecks = { duration: false, sampleRate: false, channels: false, matchesSource: false }

const measure = async (format: 'wav' | 'flac' | 'mp3') => {
  const blob = (await encodeAudioChunks([source], { format })).blob

  if (!blob) throw new Error('The export produced no blob.')
  const track = await new Input({ source: new BlobSource(blob), formats: ALL_FORMATS }).getPrimaryAudioTrack()
  const duration = await new Input({ source: new BlobSource(blob), formats: ALL_FORMATS }).computeDuration()
  const decoded = await new AudioContext({ sampleRate }).decodeAudioData(await blob.arrayBuffer())
  const left = bestCorrelation(source.getChannelData(0), decoded.getChannelData(0))
  const right = bestCorrelation(source.getChannelData(1), decoded.getChannelData(1))

  return {
    bytes: blob.size,
    duration,
    sampleRate: track?.sampleRate,
    channels: track?.numberOfChannels,
    left,
    right,
    passed: {
      duration: Math.abs(duration - frames / sampleRate) < 0.1,
      sampleRate: track?.sampleRate === sampleRate && decoded.sampleRate === sampleRate,
      channels: track?.numberOfChannels === 2 && decoded.numberOfChannels === 2,
      matchesSource: left > 0.95 && right > 0.95,
    },
  }
}

const run = async () => {
  const supported = await getSupportedExportAudioFormats({ sampleRate, numberOfChannels: 2 })
  const results: Record<string, boolean> = {}
  const measured = []

  for (const format of exportAudioFormats) results[`${format}-supported`] = supported.includes(format)

  for (const format of ['wav', 'flac', 'mp3'] as const) {
    const outcome = await measure(format).catch((error) => ({ error: String(error), passed: noChecks }))

    measured.push({ format, ...outcome })

    for (const check of ['duration', 'sampleRate', 'channels', 'matchesSource'] as const) results[`${format}-${check}`] = outcome.passed[check]
  }

  Object.assign(window, { __browserFixtureResults: results, __browserFixtureData: { supported, measured } })
}

run().catch((error) => {
  Object.assign(window, { __browserFixtureError: String(error) })
})
