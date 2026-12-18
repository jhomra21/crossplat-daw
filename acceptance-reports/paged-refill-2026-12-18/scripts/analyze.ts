
// Summarises one trace: frames, main-thread time, rAF callbacks, JS attribution (CPU profile, mapped through the build's source maps).
import { TraceMap, originalPositionFor } from "/Users/juan/.t3/worktrees/daw-browser-convex/t3-cbfdd115-a3b57436413bc806/node_modules/@jridgewell/trace-mapping"
import { existsSync, readFileSync } from "node:fs"
const base = Bun.argv[2]               // e.g. out/devices-panel
const distDir = Bun.argv[3]            // client dir holding assets/*.map (unminified runs) or ""
const t = JSON.parse(readFileSync(base + ".trace.json", "utf8"))
const ev = t.traceEvents
const names = new Map<string,string>()
for (const e of ev) if (e.ph === "M" && e.name === "thread_name") names.set(e.pid + ":" + e.tid, e.args.name)
const cnt = new Map<string,number>()
for (const e of ev) { const k = e.pid + ":" + e.tid; cnt.set(k, (cnt.get(k) ?? 0) + 1) }
const mainKey = [...cnt.keys()].filter((k) => names.get(k) === "CrRendererMain").sort((a, b) => cnt.get(b)! - cnt.get(a)!)[0]
const [mainPid, mainTid] = mainKey.split(":").map(Number)
const onMain = (e: any) => e.pid === mainPid && e.tid === mainTid
const mainX = ev.filter((e: any) => onMain(e) && e.ph === "X")
const runTasks = mainX.filter((e: any) => e.name === "RunTask").sort((a: any, b: any) => a.ts - b.ts)
const t0 = runTasks[0].ts, t1 = runTasks.at(-1).ts + runTasks.at(-1).dur
const windowS = (t1 - t0) / 1e6
const ms = (us: number) => us / 1000
const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : 0 }
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0)
const r2 = (x: number) => Math.round(x * 100) / 100

// 1. Main-thread busy time
const busyUs = sum(runTasks.map((e: any) => e.dur))

// 2. Frames: ProxyMain::BeginMainFrame (one per compositor BeginMainFrame), aborted = MainFrameAborted inside it
const frames = mainX.filter((e: any) => e.name === "ProxyMain::BeginMainFrame").sort((a: any, b: any) => a.ts - b.ts)
const aborted = mainX.filter((e: any) => e.name === "MainFrameAborted")
const inside = (outer: any, e: any) => e.ts >= outer.ts && e.ts <= outer.ts + outer.dur
const frameRows = frames.map((f: any) => ({ dur: f.dur, aborted: aborted.some((a: any) => inside(f, a)), ts: f.ts }))
const doneRows = frameRows.filter((f: any) => !f.aborted), abortRows = frameRows.filter((f: any) => f.aborted)
const rafs = mainX.filter((e: any) => e.name === "FireAnimationFrame")
const rafCallsPerFrame = rafs.length / Math.max(1, frames.length)
// frames that ran rAF callbacks
const framesWithRaf = frames.filter((f: any) => rafs.some((r: any) => inside(f, r)))
const abortedWithRaf = frameRows.filter((f: any, i: number) => f.aborted && rafs.some((r: any) => inside(frames[i], r)))

// 3. Render stages inside frames
const stage = (n: string) => sum(mainX.filter((e: any) => e.name === n).map((e: any) => e.dur))
const stages: Record<string, number> = {}
for (const n of ["FireAnimationFrame", "UpdateLayoutTree", "Layout", "PrePaint", "Paint", "Layerize", "Commit", "UpdateLayer", "IntersectionObserverController::computeIntersections"]) stages[n] = r2(ms(stage(n)) / windowS)

// 4. FunctionCall roots by function (source-mapped when the build has maps); steady = calls under 2 ms, long = calls of 2 ms or more
const fcMaps = new Map<string, TraceMap | null>()
const fcMap = (url: string) => { if (!distDir || !url.includes("/assets/")) return null; if (fcMaps.has(url)) return fcMaps.get(url)!; const file = distDir + "/assets/" + url.split("/assets/")[1] + ".map"; const m = existsSync(file) ? new TraceMap(readFileSync(file, "utf8")) : null; fcMaps.set(url, m); return m }
const fcs = mainX.filter((e: any) => e.name === "FunctionCall").sort((a: any, b: any) => a.ts - b.ts)
const fcRows = new Map<string, number[]>()
for (const e of fcs) {
  const d = e.args?.data ?? {}
  const url = String(d.url ?? "")
  const m = fcMap(url)
  let where = url.replace(/^https?:\/\/[^/]+/, "") + ":" + d.lineNumber
  if (m && d.lineNumber !== undefined) { const o = originalPositionFor(m, { line: d.lineNumber + 1, column: d.columnNumber ?? 0 }); if (o.source) where = o.source.replace(/^(\.\.\/)+/, "").replace(/^Users\/juan\/.t3\/worktrees\/daw-browser-convex\/perf-measure\//, "") + ":" + o.line }
  const k = (d.functionName || "(anon)") + " " + where
  const arr = fcRows.get(k) ?? []; arr.push(e.dur); fcRows.set(k, arr)
}
const topFc = [...fcRows].map(([k, durs]) => {
  const steady = durs.filter((x) => x < 2000), long = durs.filter((x) => x >= 2000)
  return { fn: k, perSec: r2(durs.length / windowS), steadyUsMean: r2(sum(steady) / Math.max(1, steady.length)), steadyUsP50: r2(pct(steady, .5)), steadyMsPerSec: r2(ms(sum(steady)) / windowS), longCalls: long.length, longMs: r2(ms(sum(long))), totalMsPerSec: r2(ms(sum(durs)) / windowS) }
}).sort((x, y) => y.totalMsPerSec - x.totalMsPerSec).slice(0, 25)
const longTasks = runTasks.filter((e: any) => e.dur > 16000).map((e: any) => {
  const inner = fcs.filter((c: any) => c.ts >= e.ts && c.ts <= e.ts + e.dur).sort((x: any, y: any) => y.dur - x.dur)[0]
  return { atS: r2((e.ts - t0) / 1e6), ms: r2(ms(e.dur)), biggestFunctionCall: inner ? (inner.args?.data?.functionName || "(anon)") + " " + r2(ms(inner.dur)) + "ms" : "none" }
})
const longUs = sum(runTasks.filter((e: any) => e.dur > 16000).map((e: any) => e.dur))

// 5. CPU profile of the renderer main thread
const profiles = ev.filter((e: any) => e.name === "Profile" && e.pid === mainPid && e.tid === mainTid)
const profId = profiles.at(-1)?.id
const chunks = ev.filter((e: any) => e.name === "ProfileChunk" && e.pid === mainPid && e.id === profId)
const nodes = new Map<number, any>()
const samples: number[] = [], deltas: number[] = []
for (const c of chunks) {
  const d = c.args.data
  for (const n of d.cpuProfile?.nodes ?? []) nodes.set(n.id, n)
  samples.push(...(d.cpuProfile?.samples ?? [])); deltas.push(...(d.timeDeltas ?? []))
}
const maps = new Map<string, TraceMap | null>()
const mapFor = (url: string) => {
  if (!distDir || !url.includes("/assets/")) return null
  if (maps.has(url)) return maps.get(url)!
  const file = distDir + "/assets/" + url.split("/assets/")[1] + ".map"
  const m = existsSync(file) ? new TraceMap(readFileSync(file, "utf8")) : null
  maps.set(url, m); return m
}
const keyOf = (id: number) => {
  const cf = nodes.get(id)?.callFrame
  if (!cf) return "?"
  const url = String(cf.url ?? "")
  const m = mapFor(url)
  if (m && cf.lineNumber !== undefined) {
    const o = originalPositionFor(m, { line: cf.lineNumber + 1, column: cf.columnNumber ?? 0 })
    if (o.source) return (cf.functionName || "(anon)") + " " + o.source.replace(/^(\.\.\/)+/, "") + ":" + o.line
  }
  return (cf.functionName || "(anon)") + (url ? " " + url.replace(/^https?:\/\/[^/]+/, "") + ":" + cf.lineNumber : "")
}
const parent = (id: number) => nodes.get(id)?.parent as number | undefined
const self = new Map<string, number>(), total = new Map<string, number>()
let sampled = 0, idle = 0
const keyCache = new Map<number, string>()
const key = (id: number) => { let k = keyCache.get(id); if (!k) { k = keyOf(id); keyCache.set(id, k) } return k }
for (let i = 0; i < samples.length; i++) {
  const w = deltas[i + 1] ?? deltas[i] ?? 0
  const id = samples[i]
  const fn = nodes.get(id)?.callFrame?.functionName
  if (fn === "(idle)") { idle += w; continue }
  if (fn === "(root)") continue
  sampled += w
  self.set(key(id), (self.get(key(id)) ?? 0) + w)
  const seen = new Set<string>()
  for (let n: number | undefined = id; n !== undefined; n = parent(n)) {
    const k = key(n)
    if (k === "(root) ?" || nodes.get(n)?.callFrame?.functionName === "(root)") continue
    if (!seen.has(k)) { seen.add(k); total.set(k, (total.get(k) ?? 0) + w) }
  }
}
const top = (m: Map<string, number>, n: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ fn: k, msPerSec: r2(ms(v) / windowS), pctOfWindow: r2(v / (windowS * 1e6) * 100) }))

// 6. Audio worklet thread and compositor
const worklet = ev.filter((e: any) => e.pid === mainPid && names.get(e.pid + ":" + e.tid) === "Realtime AudioWorklet thread" && e.ph === "X" && e.name === "FunctionCall")
const wk = new Map<string, { n: number; us: number }>()
for (const e of worklet) { const k = String(e.args?.data?.url ?? "").split("/").pop() + " " + e.args?.data?.functionName; const r = wk.get(k) ?? { n: 0, us: 0 }; r.n++; r.us += e.dur; wk.set(k, r) }
const count = (n: string, ph?: string) => ev.filter((e: any) => e.name === n && (!ph || e.ph === ph)).length
const rasterUs = sum(ev.filter((e: any) => e.name === "RasterTask" && e.ph === "X").map((e: any) => e.dur))
const gpuUs = sum(ev.filter((e: any) => e.name === "GPUTask" && e.ph === "X").map((e: any) => e.dur))

const out = {
  base, windowS: r2(windowS),
  longTasksOver16ms: longTasks, mainThread: { busyMsPerSec: r2(ms(busyUs) / windowS), busyExcludingLongTasksMsPerSec: r2(ms(busyUs - longUs) / windowS), busyPct: r2(busyUs / (windowS * 1e6) * 100), sampledNonIdlePct: r2(sampled / (windowS * 1e6) * 100), idlePct: r2(idle / (windowS * 1e6) * 100) },
  frames: {
    beginMainFrames: frames.length, perSec: r2(frames.length / windowS),
    committedPerSec: r2(doneRows.length / windowS), abortedNoUpdatePerSec: r2(abortRows.length / windowS), abortedPct: r2(abortRows.length / frames.length * 100),
    framesWithRafPerSec: r2(framesWithRaf.length / windowS), abortedAfterRunningRafPerSec: r2(abortedWithRaf.length / windowS),
    frameMsAll: { mean: r2(ms(sum(frameRows.map((f: any) => f.dur)) / frames.length)), p50: r2(ms(pct(frameRows.map((f: any) => f.dur), .5))), p95: r2(ms(pct(frameRows.map((f: any) => f.dur), .95))), p99: r2(ms(pct(frameRows.map((f: any) => f.dur), .99))), max: r2(ms(pct(frameRows.map((f: any) => f.dur), 1))), over16ms: frameRows.filter((f: any) => f.dur > 16000).length },
    frameMsCommitted: { mean: r2(ms(sum(doneRows.map((f: any) => f.dur)) / Math.max(1, doneRows.length))), p50: r2(ms(pct(doneRows.map((f: any) => f.dur), .5))), p95: r2(ms(pct(doneRows.map((f: any) => f.dur), .95))) },
    frameMsAborted: { mean: r2(ms(sum(abortRows.map((f: any) => f.dur)) / Math.max(1, abortRows.length))), p50: r2(ms(pct(abortRows.map((f: any) => f.dur), .5))), p95: r2(ms(pct(abortRows.map((f: any) => f.dur), .95))) },
    mainFrameMsPerSecCommitted: r2(ms(sum(doneRows.map((f: any) => f.dur))) / windowS), mainFrameMsPerSecAborted: r2(ms(sum(abortRows.map((f: any) => f.dur))) / windowS),
    rafCallbacksPerSec: r2(rafs.length / windowS), rafCallbacksPerFrame: r2(rafCallsPerFrame),
    drawAndSwapPerSec: r2(count("Display::DrawAndSwap") / windowS), viz_presentedPerSec: r2(count("Graphics.Pipeline.DrawAndSwap", "b") / windowS),
  },
  stagesMsPerSec: stages,
  topFunctionCalls: topFc,
  cpuProfile: { selfTop: top(self, 30), totalTop: top(total, 45) },
  worklet: [...wk].map(([k, v]) => ({ fn: k, perSec: r2(v.n / windowS), msPerSec: r2(ms(v.us) / windowS), usPerCall: r2(v.us / v.n) })).sort((a, b) => b.msPerSec - a.msPerSec).slice(0, 8),
  rasterMsPerSec: r2(ms(rasterUs) / windowS), gpuTaskMsPerSec: r2(ms(gpuUs) / windowS),
}
await Bun.write(base + ".summary.json", JSON.stringify(out, null, 2))
console.log(JSON.stringify({ ...out, cpuProfile: undefined, topFunctionCalls: out.topFunctionCalls.slice(0, 8) }, null, 1))
