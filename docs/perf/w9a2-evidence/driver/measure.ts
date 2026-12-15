// W9-A2 driver (throwaway, never product code). Loads the real portable host + wasm in bun, builds a graph like the
// 30-track fixture, and after each step records: resident pages of the wasm memory (mincore), non-zero bytes, and, when the
// wasm was built with w9a2_probe.cpp, the owner of each large allocation and of each Core member.
// usage: bun measure.ts <empty|t1|t30> [--wasm path] [--blocks N] [--order asset-first|graph-first] [--out file]
import { dlopen, FFIType, ptr } from 'bun:ffi'
import { encodeSaturatorProcessorState, encodeUtilityProcessorState } from '@daw-browser/audio-core-contract'
import { createDefaultSaturatorParams, createDefaultSynthParams, createDefaultUtilityParams } from '@daw-browser/shared'
import { compilePortableSynthConfiguration } from '../../../../packages/audio-engine/src/portable-session-compiler'
import { getEffectTiming } from '../../../../packages/audio-engine/src/effects/timing'

const args = process.argv.slice(2)
const scenario = args[0] ?? 't30'
const opt = (name: string, fallback: string) => { const i = args.indexOf('--' + name); return i >= 0 ? (args[i + 1] ?? fallback) : fallback }
const root = new URL('../../../../', import.meta.url).pathname
const wasmPath = opt('wasm', '/tmp/w9a2-build/wasm/audio-core/daw-audio-core-wasm.wasm')
const renderBlocks = Number(opt('blocks', '1875'))
const order = opt('order', 'asset-first')
const outPath = opt('out', '')
const maxFrames = Number(opt('frames', '8192'))
const PAGE = 16384

const libc = dlopen('/usr/lib/libSystem.B.dylib', { mincore: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 }, getpagesize: { args: [], returns: FFIType.i32 } })
if (libc.symbols.getpagesize() !== PAGE) throw new Error('unexpected page size')

const hostUrl = root + 'public/audio-worklets/daw-portable-audio-core-host-v2.js'
const { DawPortableAudioCoreHost } = await import(hostUrl)

let phase = 0
const hostMallocs: { ptr: number; size: number; phase: number }[] = []
let instance: WebAssembly.Instance | undefined
const realInstantiate = WebAssembly.instantiate.bind(WebAssembly)
// The host does not keep the instance; the probe's exports live on it.
;(WebAssembly as any).instantiate = async (...a: any[]) => { const r = await (realInstantiate as any)(...a); const real = r instanceof WebAssembly.Instance ? r : r.instance
  ;(real.exports as any).w9_set_phase?.(phase)
  // The host calls exports.malloc for its own scratch; log those calls (the core's own `new` is logged inside the wasm).
  const rawMalloc = real.exports.malloc as (n: number) => number
  const exportsView = { ...real.exports, malloc: (n: number) => { const p = rawMalloc(n); hostMallocs.push({ ptr: p, size: n, phase }); return p } }
  instance = Object.create(real, { exports: { value: exportsView } }) as WebAssembly.Instance
  return instance }

const messages: any[] = []
const host = new DawPortableAudioCoreHost({ sampleRate: 48_000, postMessage: (m: unknown) => messages.push(m), close: () => undefined })

const mixerTargets = [
  { id: 'mixer.gain', target: 26, minValue: 0, maxValue: 4 }, { id: 'mixer.pan', target: 27, minValue: -1, maxValue: 1 },
  { id: 'mixer.mute', target: 28, minValue: 0, maxValue: 1 }, { id: 'mixer.solo', target: 29, minValue: 0, maxValue: 1 },
]
const satTargets = [['saturator.driveDb', 69], ['saturator.colorFrequencyHz', 70], ['saturator.outputDb', 72], ['saturator.dryWet', 73], ['saturator.colorHighDb', 203], ['saturator.colorLowDb', 204], ['saturator.colorWidth', 205], ['saturator.bassThresholdDb', 206], ['saturator.warpDepth', 207], ['saturator.warpPeriod', 208]]
const utilTargets = [['utility.gainDb', 1], ['utility.balance', 3], ['utility.width', 4], ['utility.bassMonoHz', 210], ['utility.midSide', 211]]
const fx = (id: string, instanceId: number, kind: string, kindId: number, stateVersion: number, state: Uint8Array, timingInput: any, targets: any[][]) => {
  const timing = getEffectTiming(timingInput, 48_000, 120)
  return { id, instanceId, kind, kindId, stateVersion, state, parameterTargets: targets.map(([id, target]) => ({ id, target })), bypassed: false,
    latencyFrames: timing.latencyFrames, tailFrames: timing.tail.kind === 'finite' ? timing.tail.frames : 0 }
}
const satTiming = { kind: 'saturator', params: createDefaultSaturatorParams() }
const utilTiming = { kind: 'utility', params: { version: 1, state: createDefaultUtilityParams() } }
const chainLatency = process.env.W9_NO_FX ? 0 : getEffectTiming(satTiming as any, 48_000, 120).latencyFrames + getEffectTiming(utilTiming as any, 48_000, 120).latencyFrames
const synth = compilePortableSynthConfiguration('synth', 'synth:1', { ...createDefaultSynthParams(), polyphony: 1 }).state
const audioCount = scenario === 'empty' ? 1 : scenario === 't1' ? 1 : 30
const withInstrument = scenario === 't30'
const withAsset = scenario !== 'empty'
const assetFrames = 90 * 48_000
const assetId = 'fixture-90s'
const audioIds = Array.from({ length: audioCount }, (_, i) => 'track-' + i)
const nodes: any[] = audioIds.map((id, i) => ({ id, kind: 'source', inputLayout: 'stereo', outputLayout: 'stereo', latencyFrames: 0, processorOrder: [],
  mixer: { instanceId: 100 + i, gain: 1, pan: 0, muted: false, soloed: false, parameterTargets: mixerTargets } }))
if (withInstrument) nodes.push({ id: 'synth', kind: 'instrument', inputLayout: 'stereo', outputLayout: 'stereo', latencyFrames: chainLatency, instrument: synth, ...(process.env.W9_NO_SYNTH ? { kind: 'source', instrument: undefined } : {}),
  processorOrder: process.env.W9_NO_FX ? [] : [
    ...(process.env.W9_ONLY === 'util' ? [] : [fx('sat', 2001, 'saturator', 2, 2, encodeSaturatorProcessorState(createDefaultSaturatorParams()), satTiming, satTargets)]),
    ...(process.env.W9_ONLY === 'sat' ? [] : [fx('util', 2002, 'utility', 1, 2, encodeUtilityProcessorState(createDefaultUtilityParams()), utilTiming, utilTargets)]),
  ],
  mixer: { instanceId: 500, gain: 1, pan: 0, muted: false, soloed: false, parameterTargets: mixerTargets } })
nodes.push({ id: 'master', kind: 'master', inputLayout: 'stereo', outputLayout: 'stereo', latencyFrames: 0, processorOrder: [],
  mixer: { instanceId: 900, gain: 1, pan: 0, muted: false, soloed: false, parameterTargets: mixerTargets } })
const sourceIds = [...audioIds, ...(withInstrument ? ['synth'] : [])]
const graph = { version: 1, revision: 1, masterNodeId: 'master', sampleRate: 48_000, bpm: 120,
  assets: withAsset ? [{ version: 1, assetId, frameCount: assetFrames, sampleRateHz: 48_000, channelCount: 2 }] : [],
  nodes, edges: sourceIds.map((id) => ({ version: 1, id: id + '-master', fromNodeId: id, toNodeId: 'master', gain: 1, tap: 'post-fader', sidechain: false, pdcDelayFrames: withInstrument && id !== 'synth' ? chainLatency : 0 })) }

type Snap = { label: string; residentBytes: number; nonZeroBytes: number; nonZeroPages: number; mallocInUse?: number; sbrkTop?: number; owners?: any[] }
const snaps: Snap[] = []
const setPhase = (n: number) => { phase = n; (instance?.exports as any)?.w9_set_phase?.(n) }
const phaseNames = ['pre', 'initialize', 'register-asset', 'prepare-graph', 'publish', 'transport-sources', 'render']

const residency: Uint8Array[] = []
let base = 0
let residentVec: Uint8Array
const cstr = (mem: WebAssembly.Memory, p: number) => { const b = new Uint8Array(mem.buffer, p); let e = 0; while (b[e]) e++; return new TextDecoder().decode(b.subarray(0, e)) }

const snap = (label: string) => {
  const mem: WebAssembly.Memory = host.memory ?? (instance!.exports as any).memory
  const buf = mem.buffer
  const bytes = new Uint8Array(buf)
  const pages = bytes.length / PAGE
  base = Number(ptr(bytes))
  residentVec = new Uint8Array(pages)
  if (libc.symbols.mincore(base, bytes.length, residentVec) !== 0) throw new Error('mincore failed')
  const words = new Uint32Array(buf)
  const nz = new Uint32Array(pages)
  const nz4 = new Uint8Array(pages * 4)
  let resident = 0, nonZeroBytes = 0, nonZeroPages = 0
  for (let p = 0; p < pages; p++) {
    if (!(residentVec[p] & 1)) continue
    resident++
    let count = 0
    const start = p * (PAGE / 4)
    for (let w = start; w < start + PAGE / 4; w++) { const v = words[w]; if (v !== 0) { count += (v & 0xff ? 1 : 0) + (v & 0xff00 ? 1 : 0) + (v & 0xff0000 ? 1 : 0) + (v >>> 24 ? 1 : 0); nz4[p * 4 + ((w - start) >> 10)] = 1 } }
    nz[p] = count
    nonZeroBytes += count
    if (count) nonZeroPages++
  }
  residency.push(residentVec.slice())
  const out: Snap = { label, residentBytes: resident * PAGE, nonZeroBytes, nonZeroPages }
  const ex: any = instance?.exports
  if (ex?.w9_stats) {
    const st = new Uint32Array(4)
    const scratch = ex.malloc(16)
    ex.w9_stats(scratch)
    st.set(new Uint32Array(mem.buffer, scratch, 4)); ex.free(scratch)
    out.mallocInUse = st[0]; out.sbrkTop = st[2]
    out.owners = owners(mem, ex, residentVec, nz, st[3], nz4)
  }
  snaps.push(out)
}

// Resident and non-zero bytes of [start, start+size), counting only resident pages; pages = 16 KiB pages of the range with any non-zero byte.
const rangeStats = (nz: Uint32Array, vec: Uint8Array, mem: WebAssembly.Memory, start: number, size: number, nz4?: Uint8Array) => {
  let resident = 0, nonZero = 0, nonZeroPages = 0, nonZeroPages4k = 0
  const bytes = new Uint8Array(mem.buffer)
  const end = start + size
  for (let p = Math.floor(start / PAGE); p <= Math.floor((end - 1) / PAGE); p++) {
    if (!(vec[p] & 1)) continue
    const a = Math.max(start, p * PAGE), b = Math.min(end, (p + 1) * PAGE)
    resident += b - a
    if (nz[p] === 0) continue
    let count = nz[p]
    if (!(a === p * PAGE && b === (p + 1) * PAGE)) { count = 0; for (let i = a; i < b; i++) if (bytes[i] !== 0) count++ }
    nonZero += count
    if (count) nonZeroPages++
    if (nz4) for (let k = 0; k < 4; k++) { const ka = p * PAGE + k * 4096; if (nz4[p * 4 + k] && ka < end && ka + 4096 > start) nonZeroPages4k++ }
  }
  return { resident, nonZero, nonZeroPages, nonZeroPages4k }
}

// Rows: the Core object and each member, then every other logged allocation (>= 1 KiB, still live) grouped by phase and size.
const owners = (mem: WebAssembly.Memory, ex: any, vec: Uint8Array, nz: Uint32Array, coreSize: number, nz4: Uint8Array) => {
  const count = ex.w9_log_count()
  const log = new Uint32Array(mem.buffer, ex.w9_log_ptr(), count * 4)
  const rows: any[] = []
  const groups = new Map<string, any>()
  let coreBase = 0
  for (let i = 0; i < count; i++) {
    const [p, size, ph, freed] = [log[i * 4], log[i * 4 + 1], log[i * 4 + 2], log[i * 4 + 3]]
    if (freed) continue
    if (size === coreSize && !coreBase) { coreBase = p; continue }
    const st = rangeStats(nz, vec, mem, p, size, nz4)
    const key = (phaseNames[ph] ?? ph) + '|' + size
    const g = groups.get(key) ?? { kind: 'alloc', phase: phaseNames[ph] ?? ph, each: size, count: 0, bytes: 0, residentBytes: 0, nonZeroBytes: 0, nonZeroPages: 0 }
    g.count++; g.bytes += size; g.residentBytes += st.resident; g.nonZeroBytes += st.nonZero; g.nonZeroPages += st.nonZeroPages; g.nonZeroPages4k = (g.nonZeroPages4k ?? 0) + st.nonZeroPages4k
    groups.set(key, g)
  }
  for (const m of hostMallocs) {
    if (m.size < 1024) continue
    const st = rangeStats(nz, vec, mem, m.ptr, m.size, nz4)
    rows.push({ kind: 'host-malloc', phase: phaseNames[m.phase] ?? m.phase, each: m.size, count: 1, bytes: m.size, residentBytes: st.resident, nonZeroBytes: st.nonZero, nonZeroPages: st.nonZeroPages, nonZeroPages4k: st.nonZeroPages4k })
  }
  rows.push(...groups.values())
  if (coreBase) {
    const whole = rangeStats(nz, vec, mem, coreBase, coreSize, nz4)
    rows.push({ kind: 'core', name: 'Core (whole object)', bytes: coreSize, residentBytes: whole.resident, nonZeroBytes: whole.nonZero, nonZeroPages: whole.nonZeroPages, nonZeroPages4k: whole.nonZeroPages4k })
    for (let m = 0; m < ex.w9_member_count(); m++) {
      const off = ex.w9_member_offset(m), size = ex.w9_member_size(m)
      const st = rangeStats(nz, vec, mem, coreBase + off, size, nz4)
      rows.push({ kind: 'core-member', name: cstr(mem, ex.w9_member_name(m)), bytes: size, residentBytes: st.resident, nonZeroBytes: st.nonZero, nonZeroPages: st.nonZeroPages, nonZeroPages4k: st.nonZeroPages4k })
    }
  }
  return rows.sort((a, b) => b.residentBytes - a.residentBytes || b.bytes - a.bytes)
}

const send = (m: any) => host.handleMessage({ version: 2, ...m })
const wasmBytes = await Bun.file(wasmPath).arrayBuffer()
setPhase(1)
const ok = await host.initialize({ wasmBytes, contractHash: 'w9a2', maxFramesPerBlock: maxFrames })
if (!ok) throw new Error('initialize failed ' + JSON.stringify(messages))
snap('after-initialize')

const registerAsset = () => {
  setPhase(2)
  send({ type: 'register-asset', requestId: 10, generation: 1, asset: graph.assets[0],
    planes: [new Float32Array(assetFrames).fill(0.1), new Float32Array(assetFrames).fill(0.1)] })
  snap('after-register-asset')
}
const prepareGraph = () => {
  setPhase(3)
  send({ type: 'prepare-graph', requestId: 1, snapshot: graph })
  console.log('graphPrepareResult', host.graphPrepareResult)
  snap('after-prepare-graph')
  setPhase(4)
  send({ type: 'publish-graph', requestId: 2, revision: 1 })
  snap('after-publish')
}
if (withAsset && order === 'asset-first') registerAsset()
prepareGraph()
if (withAsset && order === 'graph-first') registerAsset()

setPhase(5)
send({ type: 'transport', requestId: 3, epoch: 1, running: true, frame: 0 })
if (withAsset) send({ type: 'schedule-sources', requestId: 4, revision: 1, epoch: 1, events: audioIds.map((id, i) => ({
  version: 1, epoch: 1, sequence: i + 1, sourceNodeId: id, assetId, startFrame: 0, stopFrame: 60 * 48_000, sourceOffsetFrame: 0,
  sourceFrameCount: 60 * 48_000, gain: 0.1, fadeInStartFrame: 0, fadeInEndFrame: 0, fadeOutStartFrame: 60 * 48_000, fadeOutEndFrame: 60 * 48_000 })) })
if (withInstrument) send({ type: 'instrument-events', epoch: 1, events: [{ nodeId: 'synth', noteId: 1, sequence: 1, frame: 0, type: 'note-on', channel: 0, note: 60, value: 0.8 }] })
snap('after-transport-sources')

setPhase(6)
const left = new Float32Array(128), right = new Float32Array(128)
for (let b = 0; b < renderBlocks; b++) host.process([], [[left, right]])
snap('after-render-' + renderBlocks + '-blocks')


// Pages that became resident while rendering, by the owner whose range contains them.
const renderGrowth = () => {
  const ex: any = instance!.exports
  const mem: WebAssembly.Memory = host.memory
  const before = residency[residency.length - 2], after = residency[residency.length - 1]
  const count = ex.w9_log_count()
  const log = new Uint32Array(mem.buffer, ex.w9_log_ptr(), count * 4)
  const spans: { name: string; start: number; end: number }[] = []
  for (let i = 0; i < count; i++) {
    const [p, size, ph, freed] = [log[i * 4], log[i * 4 + 1], log[i * 4 + 2], log[i * 4 + 3]]
    if (!freed) spans.push({ name: 'new[] ' + (phaseNames[ph] ?? ph) + ' ' + size, start: p, end: p + size })
  }
  for (const m of hostMallocs) spans.push({ name: 'host malloc ' + (phaseNames[m.phase] ?? m.phase) + ' ' + m.size, start: m.ptr, end: m.ptr + m.size })
  const grown = new Map<string, number>()
  let unloggedMin = Infinity, unloggedMax = 0
  for (let p = 0; p < after.length; p++) {
    if (!(after[p] & 1) || (before[p] & 1)) continue
    const addr = p * PAGE
    const span = spans.filter((x) => x.start < addr + PAGE && x.end > addr).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0]
    const name = span ? span.name : 'no logged owner (static data / stack / allocator / small blocks)'
    grown.set(name, (grown.get(name) ?? 0) + PAGE)
    if (!span) { unloggedMin = Math.min(unloggedMin, addr); unloggedMax = Math.max(unloggedMax, addr + PAGE) }
  }
  const lowestHeap = Math.min(...spans.map((x) => x.start))
  return [...grown].map(([name, bytes]) => ({ name, bytes })).sort((a, b) => b.bytes - a.bytes).concat([{ name: 'unlogged growth address range ' + unloggedMin + '..' + unloggedMax + '; lowest logged heap block ' + lowestHeap, bytes: 0 }])
}
// Owner attribution needs the probe build; a product wasm has no w9_* exports and reports the snapshots only.
const renderGrowthRows = (instance!.exports as any).w9_log_count ? renderGrowth() : []
const vm = Bun.spawnSync(['vmmap', '-v', String(process.pid)]).stdout.toString().split('\n').filter((l) => /\b256\.0M\b|268435456|\[ 256M\]/.test(l) || /App-Specific|WebAssembly|WASM/i.test(l)).slice(0, 12)
const result = { scenario, order, wasmPath, renderBlocks, maxFrames, faults: messages.filter((m) => m.type === 'fault'), rejected: messages.filter((m) => m.result === 'rejected'), snaps, renderGrowth: renderGrowthRows, hostMallocs, vmmapRegionLines: vm }
const json = JSON.stringify(result, null, 1)
if (outPath) await Bun.write(outPath, json)
const mb = (n: number) => (n / 1048576).toFixed(2)
for (const s of snaps) console.log(s.label.padEnd(34), 'resident', mb(s.residentBytes).padStart(7), 'MiB  nonzero', mb(s.nonZeroBytes).padStart(7), 'MiB  nz-pages', mb(s.nonZeroPages * PAGE).padStart(7), 'MiB', s.mallocInUse !== undefined ? 'malloc-in-use ' + mb(s.mallocInUse) : '')
console.log('faults', result.faults.length, 'rejected', result.rejected.length)
