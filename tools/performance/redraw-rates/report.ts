// Prints the per-scenario table (median of the runs) from the summaries analyze.ts wrote.
// Usage: bun tools/performance/redraw-rates/report.ts <out-directory>
import { Glob } from "bun"
import path from "node:path"
import { z } from "zod"
import { percentile, round2 } from "./trace"

const outDirectory = Bun.argv[2]

if (!outDirectory) throw new Error("Usage: report.ts <out-directory>")

const summarySchema = z.object({
  run: z.string(),
  mainThread: z.object({ busyExcludingLongTasksMsPerSec: z.number() }),
  frames: z.object({
    mainPerSec: z.number(),
    committedPerSec: z.number(),
    abortedNoUpdatePerSec: z.number(),
    abortedSharePct: z.number(),
    rafCallbacksPerSec: z.number(),
    abortedMsPerSec: z.number(),
    committedMsPerSec: z.number(),
  }),
})

const summaries = await Promise.all(
  (await Array.fromAsync(new Glob("*.summary.json").scan(outDirectory))).toSorted().map(async (file) => summarySchema.parse(await Bun.file(path.join(outDirectory, file)).json())),
)

const scenarios = Map.groupBy(summaries, (summary) => summary.run.replace(/-\d+$/, ""))
const median = (values: number[]) => round2(percentile(values, 0.5))

console.log("| Scenario | runs | main frames/s | committed/s | NO_UPDATE/s | NO_UPDATE share % | rAF callbacks/s | aborted ms/s | committed ms/s | steady busy ms/s |")

console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")

for (const [scenario, set] of scenarios) {
  const cells = [
    set.map((s) => s.frames.mainPerSec),
    set.map((s) => s.frames.committedPerSec),
    set.map((s) => s.frames.abortedNoUpdatePerSec),
    set.map((s) => s.frames.abortedSharePct),
    set.map((s) => s.frames.rafCallbacksPerSec),
    set.map((s) => s.frames.abortedMsPerSec),
    set.map((s) => s.frames.committedMsPerSec),
    set.map((s) => s.mainThread.busyExcludingLongTasksMsPerSec),
  ]

  console.log(`| ${scenario} | ${set.length} | ${cells.map((values) => `${median(values)} (${Math.min(...values)} to ${Math.max(...values)})`).join(" | ")} |`)
}
