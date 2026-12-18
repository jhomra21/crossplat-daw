// What the spectrum analysis adds to one audio quantum in the built Wasm core, per block size and per butterfly budget: a
// track plays a sine through the v2 worklet host with a spectrum selected, and every call of process() is timed. Not a test
// (it is not a *.test.ts file, so no test run picks it up). The budget is what the worklet hands the core per quantum; the
// worst quantum of a run decides it, so this prints the worst, not the mean.
// Usage: bun native/audio-core/tools/spectrum-wasm-bench.ts [label=path.wasm ...]
// Without a path it measures public/audio-core/daw-audio-core.wasm.
import { DawPortableAudioCoreHost } from '../../../public/audio-worklets/daw-portable-audio-core-host-v2.js'
import { nativeGraphNodeId } from '../../../packages/audio-engine/src/native-host-wire'

const sessionRate = 48_000
const quantum = 128
const quanta = 6_000
const runs = 3
const blockSizes = [512, 2048, 8192, 16384]
const budgets = [Number.MAX_SAFE_INTEGER, 65_536, 32_768, 16_384, 8_192, 4_096]
const quantumMicroseconds = quantum / sessionRate * 1e6

const mixer = (instanceId: number) => ({ instanceId, gain: 1, pan: 0, muted: false, soloed: false, parameterTargets: [] })

const graph = {
  version: 1, revision: 1, masterNodeId: 'master', assets: [],
  nodes: [
    { id: 'track', kind: 'source', inputLayout: 'stereo', outputLayout: 'stereo', latencyFrames: 0, processorOrder: [], mixer: mixer(100) },
    { id: 'master', kind: 'master', inputLayout: 'stereo', outputLayout: 'stereo', latencyFrames: 0, processorOrder: [], mixer: mixer(900) },
  ],
  edges: [{ version: 1, id: 'track-master', fromNodeId: 'track', toNodeId: 'master', gain: 1, tap: 'post-fader', sidechain: false, pdcDelayFrames: 0 }],
}

const builds = Bun.argv.slice(2).filter((arg) => arg.includes('=')).map((arg) => {
  const [label, path] = arg.split('=')

  return { label, path }
})

if (builds.length === 0) builds.push({ label: 'public', path: new URL('../../../public/audio-core/daw-audio-core.wasm', import.meta.url).pathname })

type Selection = { block: number, budget: number } | null

// Microseconds each quantum took, and what the selection message itself took.
const render = async (wasmBytes: ArrayBuffer, selection: Selection) => {
  const host = new DawPortableAudioCoreHost({ sampleRate: sessionRate, postMessage: () => undefined, close: () => undefined })

  if (!await host.initialize({ wasmBytes, contractHash: 'bench', maxFramesPerBlock: quantum })) throw new Error('The core did not initialize.')
  host.handleMessage({ version: 2, type: 'prepare-graph', requestId: 1, snapshot: graph })
  host.handleMessage({ version: 2, type: 'publish-graph', requestId: 2, revision: 1 })
  host.handleMessage({ version: 2, type: 'transport', requestId: 3, epoch: 1, running: true, frame: 0 })
  const frames = quanta * quantum + 1
  let seed = 11

  const plane = (hertz: number) => Float32Array.from({ length: frames }, (_, frame) => 0.1 * Math.sin(2 * Math.PI * hertz * frame / sessionRate)
    + ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5) * 0.05)

  host.handleMessage({ version: 2, type: 'register-asset', requestId: 4, generation: 0,
    asset: { version: 1, assetId: 'bench', frameCount: frames, sampleRateHz: sessionRate, channelCount: 2 }, planes: [plane(440), plane(660)] })
  host.handleMessage({ version: 2, type: 'schedule-sources', requestId: 5, revision: 1, epoch: 1, events: [{
    version: 1, epoch: 1, sequence: 1, sourceNodeId: 'track', assetId: 'bench', startFrame: 0, stopFrame: frames,
    sourceOffsetFrame: 0, sourceFrameCount: frames, gain: 1, fadeInStartFrame: 0, fadeInEndFrame: 0, fadeOutStartFrame: frames, fadeOutEndFrame: frames,
  }] })

  let selectMicroseconds = 0

  if (selection) {
    host.spectrumButterflies = selection.budget
    const start = Bun.nanoseconds()
    host.handleMessage({ version: 2, type: 'spectrum-node', nodeId: String(nativeGraphNodeId('track')), block: selection.block, channel: 'both' })
    selectMicroseconds = (Bun.nanoseconds() - start) / 1e3
  }

  const output = [[new Float32Array(quantum), new Float32Array(quantum)]]
  const times = new Float64Array(quanta)

  for (let block = 0; block < quanta; block += 1) {
    const start = Bun.nanoseconds()
    host.process([], output)
    times[block] = (Bun.nanoseconds() - start) / 1e3
  }

  if (!output[0]?.[0]?.some((sample) => sample !== 0)) throw new Error('The render is silent.')

  return { times, selectMicroseconds }
}

const median = (values: Float64Array) => Array.from(values).sort((a, b) => a - b)[values.length >> 1] ?? 0

const bestOf = async (wasmBytes: ArrayBuffer, selection: Selection) => {
  let worst = Infinity
  let medianTime = Infinity
  let select = 0

  for (let run = 0; run < runs; run += 1) {
    const result = await render(wasmBytes, selection)
    // The first second is warm-up of the JIT, not of the core.
    const steady = result.times.subarray(500)
    worst = Math.min(worst, Math.max(...steady))
    medianTime = Math.min(medianTime, median(steady))
    select = Math.max(select, result.selectMicroseconds)
  }

  return { worst, medianTime, select }
}

for (const { label, path } of builds) {
  const wasmBytes = await Bun.file(path).arrayBuffer()
  const baseline = await bestOf(wasmBytes, null)
  console.log(`wasm ${label} quantum=${quantumMicroseconds.toFixed(0)} us, nothing selected: median ${baseline.medianTime.toFixed(1)} us, worst ${baseline.worst.toFixed(1)} us`)

  for (const block of blockSizes) {
    for (const budget of budgets) {
      const { worst, medianTime, select } = await bestOf(wasmBytes, { block, budget })
      const added = worst - baseline.medianTime
      console.log(`wasm ${label} block=${block} budget=${budget === Number.MAX_SAFE_INTEGER ? 'one-shot' : budget}: median ${medianTime.toFixed(1)} us, worst ${worst.toFixed(1)} us, worst added ${added.toFixed(1)} us = ${(added / quantumMicroseconds * 100).toFixed(1)}% of a quantum, select message ${select.toFixed(0)} us`)
    }
  }
}
