import { expect, test } from 'bun:test'
import { nativeGraphNodeId } from '../../../packages/audio-engine/src/native-host-wire'
import type { PortableWasmStatusMessage } from '../../../packages/audio-engine/src/portable-wasm-protocol'
import { readPortableWasmSpectrumMessage } from '../../../packages/audio-engine/src/portable-wasm-protocol'
import { decodeSpectrumFrame } from '../../../packages/audio-engine/src/spectrum-tap'

// The native core and the browser core run one SpectrumMeter on the same samples through the same cadence; they differ in
// the math library (cos, hypot, log10, exp), so the levels agree to a tolerance, not bit for bit. A level unit is 90 dB.
const levelTolerance = 1e-4
const hostUrl = new URL('../../../public/audio-worklets/daw-portable-audio-core-host-v2.js', import.meta.url)
const wasmUrl = new URL('../../../public/audio-core/daw-audio-core.wasm', import.meta.url)
const nativeUrl = new URL('../../build/audio-core-debug/audio-core/daw-spectrum-parity', import.meta.url)
const sampleRate = 48_000
const quantum = 128
const frames = 96_000

// Two different tones and noise, so every bin carries something and the channels differ.
const signal = () => {
  let seed = 7

  const plane = (hertz: number) => Float32Array.from({ length: frames }, (_, frame) => 0.3 * Math.sin(2 * Math.PI * hertz * frame / sampleRate)
    + ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5) * 0.1)

  return [plane(440), plane(3_150)]
}

const mixer = (instanceId: number) => ({ instanceId, gain: 1, pan: 0, muted: false, soloed: false, parameterTargets: [] })

const graph = {
  version: 1, revision: 1, masterNodeId: '$master', assets: [],
  nodes: [
    { id: 'track', kind: 'source', inputLayout: 'stereo', outputLayout: 'stereo', latencyFrames: 0, processorOrder: [], mixer: mixer(100) },
    { id: '$master', kind: 'master', inputLayout: 'stereo', outputLayout: 'stereo', latencyFrames: 0, processorOrder: [], mixer: mixer(900) },
  ],
  edges: [{ version: 1, id: 'track-master', fromNodeId: 'track', toNodeId: '$master', gain: 1, tap: 'post-fader', sidechain: false, pdcDelayFrames: 0 }],
}

// What the worklet hands the core per quantum: it sets how many quanta an analysis takes, so the native run must match it.
const butterfliesPerQuantum = async () => {
  const { DawPortableAudioCoreHost } = await import(hostUrl.href)

  return new DawPortableAudioCoreHost({ sampleRate, postMessage: () => undefined, close: () => undefined }).spectrumButterflies
}

const wasmLevels = async (planes: readonly Float32Array[], block: number) => {
  const { DawPortableAudioCoreHost } = await import(hostUrl.href)
  const messages: PortableWasmStatusMessage[] = []
  const host = new DawPortableAudioCoreHost({ sampleRate, postMessage: (message: PortableWasmStatusMessage) => messages.push(message), close: () => undefined })
  expect(await host.initialize({ wasmBytes: await Bun.file(wasmUrl).arrayBuffer(), contractHash: 'test-contract', maxFramesPerBlock: quantum })).toBe(true)
  host.handleMessage({ version: 2, type: 'prepare-graph', requestId: 1, snapshot: graph })
  host.handleMessage({ version: 2, type: 'publish-graph', requestId: 2, revision: 1 })
  host.handleMessage({ version: 2, type: 'transport', requestId: 3, epoch: 1, running: true, frame: 0 })
  host.handleMessage({ version: 2, type: 'register-asset', requestId: 4, generation: 0,
    asset: { version: 1, assetId: 'signal', frameCount: frames, sampleRateHz: sampleRate, channelCount: 2 }, planes })
  host.handleMessage({ version: 2, type: 'schedule-sources', requestId: 5, revision: 1, epoch: 1, events: [{
    version: 1, epoch: 1, sequence: 1, sourceNodeId: 'track', assetId: 'signal', startFrame: 0, stopFrame: frames,
    sourceOffsetFrame: 0, sourceFrameCount: frames, gain: 1, fadeInStartFrame: 0, fadeInEndFrame: 0, fadeOutStartFrame: frames, fadeOutEndFrame: frames,
  }] })
  host.handleMessage({ version: 2, type: 'spectrum-node', nodeId: String(nativeGraphNodeId('track')), block, channel: 'both' })

  for (let index = 0; index < frames / quantum; index += 1) host.process([], [[new Float32Array(quantum), new Float32Array(quantum)]])

  return messages.flatMap((message) => {
    const read = message.type === 'spectrum' ? readPortableWasmSpectrumMessage(message) : null
    const frame = read ? decodeSpectrumFrame(new DataView(read.bytes.buffer, read.bytes.byteOffset, read.bytes.byteLength), 0, true) : null

    return frame ? [frame.data] : []
  })
}

const nativeLevels = (planes: readonly Float32Array[], block: number, butterflies: number) => {
  const input = new Uint8Array(12 + 2 * frames * Float32Array.BYTES_PER_ELEMENT)
  new Uint32Array(input.buffer, 0, 3).set([block, frames, butterflies])
  planes.forEach((plane, channel) => input.set(new Uint8Array(plane.buffer), 12 + channel * frames * Float32Array.BYTES_PER_ELEMENT))
  const run = Bun.spawnSync({ cmd: [nativeUrl.pathname], stdin: input, stdout: 'pipe' })
  expect(run.exitCode).toBe(0)
  const all = new Float32Array(run.stdout.buffer.slice(run.stdout.byteOffset, run.stdout.byteOffset + run.stdout.byteLength))
  const bins = block / 2

  return Array.from({ length: all.length / bins }, (_, analysis) => all.subarray(analysis * bins, (analysis + 1) * bins))
}

for (const block of [2048, 16384]) {
  test(`the browser core's spectrum at block ${block} agrees with the native core's within ${levelTolerance} level units`, async () => {
    const planes = signal()
    const wasm = await wasmLevels(planes, block)
    const native = nativeLevels(planes, block, await butterfliesPerQuantum())
    // The browser run may end with an analysis still sliced across quanta.
    expect(wasm.length).toBeGreaterThan(40)
    // Agreement on silence would prove nothing.
    expect(Math.max(...(wasm.at(-1) ?? []))).toBeGreaterThan(0.5)
    expect(native.length - wasm.length).toBeLessThanOrEqual(1)
    let worst = 0

    wasm.forEach((levels, analysis) => {
      const reference = native[analysis]

      expect(levels.length).toBe(block / 2)
      levels.forEach((level, bin) => { worst = Math.max(worst, Math.abs(level - (reference?.[bin] ?? Infinity))) })
    })
    console.log(`spectrum parity block=${block}: ${wasm.length} analyses, worst level difference ${worst.toExponential(2)}`)
    expect(worst).toBeLessThanOrEqual(levelTolerance)
  })
}
