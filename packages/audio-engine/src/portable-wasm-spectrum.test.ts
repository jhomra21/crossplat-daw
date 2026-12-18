import { expect, test } from 'bun:test'
import { nativeGraphNodeId, nativeMasterNodeId } from './native-host-wire'
import type { PortableWasmControlMessage, PortableWasmStatusMessage } from './portable-wasm-protocol'
import { readPortableWasmSpectrumMessage } from './portable-wasm-protocol'
import { decodeSpectrumFrame } from './spectrum-tap'

const hostV2Url = new URL('../../../public/audio-worklets/daw-portable-audio-core-host-v2.js', import.meta.url)

// The tracked artifact, not the untracked build tree.
const wasmUrl = new URL('../../../public/audio-core/daw-audio-core.wasm', import.meta.url)
const sampleRate = 48_000
const quantum = 128

const mixer = (instanceId: number) => ({ instanceId, gain: 1, pan: 0, muted: false, soloed: false, parameterTargets: [] })

const graph = {
  version: 1, revision: 1, masterNodeId: '$master', assets: [],
  nodes: [
    { id: 'tone', kind: 'source', inputLayout: 'stereo', outputLayout: 'stereo', latencyFrames: 0, processorOrder: [], mixer: mixer(100) },
    { id: 'silent', kind: 'source', inputLayout: 'stereo', outputLayout: 'stereo', latencyFrames: 0, processorOrder: [], mixer: mixer(101) },
    { id: '$master', kind: 'master', inputLayout: 'stereo', outputLayout: 'stereo', latencyFrames: 0, processorOrder: [], mixer: mixer(900) },
  ],
  edges: ['tone', 'silent'].map((id) => ({ version: 1, id: `${id}-master`, fromNodeId: id, toNodeId: '$master', gain: 1, tap: 'post-fader', sidechain: false, pdcDelayFrames: 0 })),
}

type SpectrumNode = Extract<PortableWasmControlMessage, { type: 'spectrum-node' }>

// A host on the built core playing a 1 kHz sine at -6 dBFS on 'tone' and nothing on 'silent'.
const play = async () => {
  const { DawPortableAudioCoreHost } = await import(hostV2Url.href)
  const messages: PortableWasmStatusMessage[] = []
  const host = new DawPortableAudioCoreHost({ sampleRate, postMessage: (message: PortableWasmStatusMessage) => messages.push(message), close: () => undefined })
  expect(await host.initialize({ wasmBytes: await Bun.file(wasmUrl).arrayBuffer(), contractHash: 'test-contract', maxFramesPerBlock: quantum })).toBe(true)
  host.handleMessage({ version: 2, type: 'prepare-graph', requestId: 1, snapshot: graph })
  host.handleMessage({ version: 2, type: 'publish-graph', requestId: 2, revision: 1 })
  host.handleMessage({ version: 2, type: 'transport', requestId: 3, epoch: 1, running: true, frame: 0 })
  const frames = 480_000
  const sine = Float32Array.from({ length: frames }, (_, frame) => 0.5 * Math.sin(2 * Math.PI * 1000 * frame / sampleRate))
  host.handleMessage({ version: 2, type: 'register-asset', requestId: 4, generation: 0,
    asset: { version: 1, assetId: 'sine', frameCount: frames, sampleRateHz: sampleRate, channelCount: 2 }, planes: [sine, sine] })
  host.handleMessage({ version: 2, type: 'schedule-sources', requestId: 5, revision: 1, epoch: 1, events: [{
    version: 1, epoch: 1, sequence: 1, sourceNodeId: 'tone', assetId: 'sine', startFrame: 0, stopFrame: frames,
    sourceOffsetFrame: 0, sourceFrameCount: frames, gain: 1, fadeInStartFrame: 0, fadeInEndFrame: 0, fadeOutStartFrame: frames, fadeOutEndFrame: frames,
  }] })

  return { host, messages }
}

const select = (host: { handleMessage: (message: Omit<SpectrumNode, 'version'> & { version: number }) => void }, nodeId: bigint | null, block: SpectrumNode['block']) => {
  host.handleMessage({ version: 2, type: 'spectrum-node', nodeId: String(nodeId ?? 0n), block, channel: 'both' })
}

const render = (host: { process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean }, quanta: number) => {
  for (let index = 0; index < quanta; index += 1) host.process([], [[new Float32Array(quantum), new Float32Array(quantum)]])
}

const frames = (messages: readonly PortableWasmStatusMessage[]) => messages.flatMap((message) => {
  const read = message.type === 'spectrum' ? readPortableWasmSpectrumMessage(message) : null
  const frame = read ? decodeSpectrumFrame(new DataView(read.bytes.buffer, read.bytes.byteOffset, read.bytes.byteLength), 0, true) : null

  return frame ? [frame] : []
})

const peakBin = (levels: Float32Array) => levels.reduce((best, level, bin) => level > (levels[best] ?? 0) ? bin : best, 0)

test('the host posts nothing until a node is selected, and nothing again once it is cleared', async () => {
  const { host, messages } = await play()
  render(host, 200)
  expect(messages.some((message) => message.type === 'spectrum')).toBe(false)
  select(host, nativeGraphNodeId('tone'), 2048)
  render(host, 200)
  const posted = frames(messages).length
  expect(posted).toBeGreaterThan(0)
  select(host, null, 2048)
  render(host, 200)
  expect(frames(messages).length).toBe(posted)
})

test('a selected track posts its own spectrum about thirty times a second, peaking at the sine', async () => {
  const { host, messages } = await play()
  select(host, nativeGraphNodeId('tone'), 2048)
  render(host, 375)
  const posted = frames(messages)
  expect(posted.length).toBeGreaterThanOrEqual(28)
  expect(posted.length).toBeLessThanOrEqual(31)
  const last = posted.at(-1)
  expect(last?.nodeId).toBe(nativeGraphNodeId('tone'))
  expect(last?.fftSize).toBe(2048)
  expect(last?.binCount).toBe(1024)
  expect(last?.sampleRate).toBe(sampleRate)
  expect(last?.data.length).toBe(1024)
  expect(peakBin(last?.data ?? new Float32Array())).toBe(Math.round(1000 * 2048 / sampleRate))
  // 1 kHz at 0.5 reads -6 dBFS: (90 - 6) / 90 on the display scale.
  expect(Math.max(...(last?.data ?? []))).toBeCloseTo(84 / 90, 1)
})

test('a silent track and the master report their own node, and the silent track has no bin above the floor', async () => {
  const { host, messages } = await play()
  select(host, nativeGraphNodeId('silent'), 2048)
  render(host, 100)
  const silent = frames(messages).at(-1)
  expect(silent?.nodeId).toBe(nativeGraphNodeId('silent'))
  expect(Math.max(...(silent?.data ?? [1]))).toBe(0)
  select(host, nativeMasterNodeId, 2048)
  render(host, 100)
  expect(frames(messages).at(-1)?.nodeId).toBe(nativeMasterNodeId)
})

test('a 16384 block completes, however the analysis is sliced across quanta', async () => {
  const { host, messages } = await play()
  select(host, nativeGraphNodeId('tone'), 16384)
  render(host, 375)
  const last = frames(messages).at(-1)
  expect(last?.fftSize).toBe(16384)
  expect(last?.binCount).toBe(8192)
  expect(peakBin(last?.data ?? new Float32Array())).toBe(Math.round(1000 * 16384 / sampleRate))
  expect(frames(messages).length).toBeGreaterThan(10)
})

test('a malformed selection, or a block size the core refuses, is a fault and starts nothing', async () => {
  const { host, messages } = await play()
  host.handleMessage({ version: 2, type: 'spectrum-node', nodeId: 'x', block: 2048, channel: 'both' })
  host.handleMessage({ version: 2, type: 'spectrum-node', nodeId: String(nativeGraphNodeId('tone')), block: 3000, channel: 'both' })
  host.handleMessage({ version: 2, type: 'spectrum-node', nodeId: String(nativeGraphNodeId('tone')), block: 2048, channel: 'middle' })
  render(host, 100)
  expect(messages.filter((message) => message.type === 'fault').length).toBe(3)
  expect(messages.some((message) => message.type === 'spectrum')).toBe(false)
})
