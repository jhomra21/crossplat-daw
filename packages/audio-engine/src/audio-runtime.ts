import { createSilentSource, setAudioClockAlarm } from './audio-clock-alarm'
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

// Contexts whose close has begun, so that a second call does not start another.
const closing = new WeakSet<AudioContext>()

// A released effect processor ends only when it next renders, and until then Chromium keeps its node alive, closed context
// or not. So a running context renders a moment longer and then closes. One that is not running, or stops meanwhile,
// renders nothing more: it closes at once, and processors that did not end keep their nodes until the page goes.
export function closeAudioRuntime(runtime: AudioRuntime | null) {
  if (!runtime || closing.has(runtime.ctx)) return
  const { ctx, masterGain } = runtime
  closing.add(ctx)
  disconnectAudioNodes([masterGain])

  if (ctx.state === 'closed') return

  const close = () => {
    ctx.removeEventListener('statechange', closeWhenStopped)
    cancelTail()

    if (ctx.state !== 'closed') void ctx.close().catch(() => {})
  }

  const closeWhenStopped = () => { if (ctx.state !== 'running') close() }

  const cancelTail = setAudioClockAlarm(() => createSilentSource(ctx), ctx.currentTime, ctx.currentTime + CLOSE_TAIL_SEC, close)
  ctx.addEventListener('statechange', closeWhenStopped)
  closeWhenStopped()
}
