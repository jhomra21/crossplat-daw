// Summarises one trace: frames, main-thread time, rAF callbacks, stage costs and the heaviest function calls.
// Usage: bun tools/performance/redraw-rates/analyze.ts <out-directory> <run-name>
import path from "node:path"
import { percentile, readTrace, rendererMain, round2, sum, tracePath, within } from "./trace"

const [outDirectory, name] = Bun.argv.slice(2)

if (!outDirectory || !name) throw new Error("Usage: analyze.ts <out-directory> <run-name>")

const events = await readTrace(tracePath(outDirectory, name))
const { complete, runTasks, windowS } = rendererMain(events)
const ms = (us: number) => us / 1000
const perSecond = (count: number) => round2(count / windowS)
const named = (eventName: string) => complete.filter((event) => event.name === eventName)

const busyUs = sum(runTasks.map((task) => task.dur))
const longTasks = runTasks.filter((task) => task.dur > 16000)
const frames = named("ProxyMain::BeginMainFrame").toSorted((a, b) => a.ts - b.ts)
const abortedMarks = named("MainFrameAborted")
const rafCallbacks = named("FireAnimationFrame")
const rows = frames.map((frame) => ({ dur: frame.dur, aborted: abortedMarks.some((mark) => within(frame, mark)), ranRaf: rafCallbacks.some((callback) => within(frame, callback)) }))
const committed = rows.filter((row) => !row.aborted)
const aborted = rows.filter((row) => row.aborted)
const durations = (set: readonly { dur: number }[]) => set.map((row) => row.dur)
const meanMs = (set: readonly { dur: number }[]) => round2(ms(sum(durations(set)) / Math.max(1, set.length)))
const frameStats = (set: readonly { dur: number }[]) => ({ mean: meanMs(set), p50: round2(ms(percentile(durations(set), 0.5))), p95: round2(ms(percentile(durations(set), 0.95))) })
const stageMsPerSecond = (stage: string) => round2(ms(sum(named(stage).map((event) => event.dur))) / windowS)
const count = (eventName: string, phase: string) => events.filter((event) => event.name === eventName && event.ph === phase).length

// FunctionCall roots by function, 2 ms and over counted as long calls.
const calls = new Map<string, number[]>()

for (const call of named("FunctionCall")) {
  const key = call.args?.data?.functionName || "(anon)"

  calls.set(key, [...(calls.get(key) ?? []), call.dur])
}

const topFunctionCalls = [...calls]
  .map(([fn, durs]) => ({ fn, perSec: perSecond(durs.length), msPerSec: round2(ms(sum(durs)) / windowS), longCalls: durs.filter((dur) => dur >= 2000).length }))
  .toSorted((a, b) => b.msPerSec - a.msPerSec)
  .slice(0, 15)

const summary = {
  run: name,
  windowS: round2(windowS),
  mainThread: { busyMsPerSec: round2(ms(busyUs) / windowS), busyExcludingLongTasksMsPerSec: round2(ms(busyUs - sum(longTasks.map((task) => task.dur))) / windowS) },
  longTasksOver16ms: longTasks.map((task) => ({ atS: round2((task.ts - (runTasks[0]?.ts ?? 0)) / 1e6), ms: round2(ms(task.dur)) })),
  frames: {
    mainPerSec: perSecond(frames.length),
    committedPerSec: perSecond(committed.length),
    abortedNoUpdatePerSec: perSecond(aborted.length),
    abortedSharePct: round2((aborted.length / Math.max(1, frames.length)) * 100),
    framesRunningRafPerSec: perSecond(rows.filter((row) => row.ranRaf).length),
    rafCallbacksPerSec: perSecond(rafCallbacks.length),
    abortedMsPerSec: round2(ms(sum(durations(aborted))) / windowS),
    committedMsPerSec: round2(ms(sum(durations(committed))) / windowS),
    frameMsCommitted: frameStats(committed),
    frameMsAborted: frameStats(aborted),
    drawAndSwapPerSec: perSecond(events.filter((event) => event.name === "Display::DrawAndSwap").length),
    presentedPerSec: perSecond(count("Graphics.Pipeline.DrawAndSwap", "b")),
  },
  stagesMsPerSec: Object.fromEntries(["FireAnimationFrame", "UpdateLayoutTree", "Layout", "PrePaint", "Paint", "Layerize", "Commit", "UpdateLayer"].map((stage) => [stage, stageMsPerSecond(stage)])),
  topFunctionCalls,
  rasterMsPerSec: round2(ms(sum(events.filter((event) => event.name === "RasterTask" && event.ph === "X").map((event) => event.dur))) / windowS),
  gpuTaskMsPerSec: round2(ms(sum(events.filter((event) => event.name === "GPUTask" && event.ph === "X").map((event) => event.dur))) / windowS),
}

await Bun.write(path.join(outDirectory, `${name}.summary.json`), JSON.stringify(summary, null, 2))

console.log(JSON.stringify({ ...summary, topFunctionCalls: undefined }, null, 1))
