// Steady frame costs per run: frames of 5 ms or more are left out so one-off long frames do not hide the per-frame cost.
// Usage: bun tools/performance/redraw-rates/steady.ts <out-directory> <run-name>...
import path from "node:path"
import { readTrace, rendererMain, round2, sum, tracePath, within } from "./trace"

const [outDirectory, ...names] = Bun.argv.slice(2)

if (!outDirectory || names.length === 0) throw new Error("Usage: steady.ts <out-directory> <run-name>...")

const stages = ["FireAnimationFrame", "UpdateLayoutTree", "Layout", "PrePaint", "Paint", "Layerize", "Commit"]

const rows = await Promise.all(names.map(async (name) => {
  const { complete, windowS } = rendererMain(await readTrace(tracePath(outDirectory, name)))
  const frames = complete.filter((event) => event.name === "ProxyMain::BeginMainFrame")
  const marks = complete.filter((event) => event.name === "MainFrameAborted")
  const steady = frames.filter((frame) => frame.dur < 5000)
  const aborted = steady.filter((frame) => marks.some((mark) => within(frame, mark)))
  const committed = steady.filter((frame) => !aborted.includes(frame))
  const meanMs = (set: typeof steady) => sum(set.map((frame) => frame.dur)) / Math.max(1, set.length) / 1000
  const stageMeanMs = (stage: string) => sum(complete.filter((event) => event.name === stage && committed.some((frame) => within(frame, event))).map((event) => event.dur)) / Math.max(1, committed.length) / 1000

  return {
    name,
    abortedPerSec: round2(aborted.length / windowS),
    abortedMeanMs: round2(meanMs(aborted)),
    abortedMsPerSec: round2((meanMs(aborted) * aborted.length) / windowS),
    committedPerSec: round2(committed.length / windowS),
    committedMeanMs: round2(meanMs(committed)),
    committedMsPerSec: round2((meanMs(committed) * committed.length) / windowS),
    perCommittedFrameMs: Object.fromEntries(stages.map((stage) => [stage, round2(stageMeanMs(stage))])),
  }
}))

await Bun.write(path.join(outDirectory, "steady.json"), JSON.stringify(rows, null, 1))

console.log(rows.map((row) => JSON.stringify(row)).join("\n"))
