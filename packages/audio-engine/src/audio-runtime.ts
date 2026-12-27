import { disconnectAudioNodes } from './effects/chain'

export type AudioRuntime = {
  ctx: AudioContext
  masterGain: GainNode
  destination: AudioDestinationNode
}

export type AudioRuntimeOptions = {
  sampleRate?: number
  latencyHint: AudioContextLatencyCategory
}

const CANONICAL_DECODE_SAMPLE_RATE = 44_100
const CLOSE_TAIL_SEC = 0.05

export function createAudioRuntime(options: AudioRuntimeOptions): AudioRuntime {
  let ctx: AudioContext

  try {
    ctx = new AudioContext(options)
  } catch (error) {
    if (options.sampleRate === undefined || !(error instanceof Error) || error.name !== "NotSupportedError") throw error
    ctx = new AudioContext({ latencyHint: options.latencyHint })
  }

  const masterGain = ctx.createGain()
  masterGain.gain.value = 1.0

  return {
    ctx,
    masterGain,
    destination: ctx.destination,
  }
}

export async function decodeAudioData(
  _runtime: AudioRuntime | null,
  arrayBuffer: ArrayBuffer,
  targetSampleRate = CANONICAL_DECODE_SAMPLE_RATE,
) {
  if (!Number.isFinite(targetSampleRate) || targetSampleRate <= 0) {
    throw new Error(`Invalid decode sample rate: ${targetSampleRate}`)
  }

  const offline = new OfflineAudioContext(2, 1, targetSampleRate)

  return offline.decodeAudioData(arrayBuffer)
}

export async function decodeEncodedAudioData(arrayBuffer: ArrayBuffer, targetSampleRate?: number) {
  return decodeAudioData(null, arrayBuffer, targetSampleRate)
}

export function getOutputLatencySec(runtime: AudioRuntime | null) {
  if (!runtime) return 0
  const { baseLatency = 0, outputLatency = 0 } = runtime.ctx
  const total = baseLatency + outputLatency

  return Number.isFinite(total) ? total : 0
}

export function closeAudioRuntime(runtime: AudioRuntime | null) {
  if (!runtime) return
  const { ctx, masterGain, destination } = runtime
  disconnectAudioNodes([masterGain])
  const close = () => { void ctx.close().catch(() => {}) }

  if (ctx.state !== 'running') return close()
  // A released effect processor ends only when it next renders, and until then it keeps its node and this context
  // alive. So a running context renders a moment of silence and closes when that ends.
  const tail = ctx.createConstantSource()
  tail.offset.value = 0
  tail.connect(destination)
  tail.onended = close
  tail.start()
  tail.stop(ctx.currentTime + CLOSE_TAIL_SEC)
}
