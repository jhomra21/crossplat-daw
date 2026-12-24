#!/usr/bin/env bun
// Frame times during the DAW's real interactions, plus memory and CPU, in a production build.
// Usage: bun tools/performance/interactions/run.ts --dist <client build directory> --out <absolute directory>
//   [--runs 3] [--memory-runs <runs>] [--memory-blocks 1] [--trace-runs 1] [--passes 2] [--expect-hz 120] [--pilot] [--quiet]
// Each run is a fresh Helium process with a private profile. Writes <out>/<kind>-<n>/result.json (kind: frames, memory, trace).
// frames: in-page frame recorder, no tracing. trace: the compositor's presented/dropped frame report. memory: process tree memory and CPU.
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { median } from "../baseline/stats"
import { quietLoadAverage } from "../contract/machine"
import { argumentValue } from "../contract/spec"
import { runLaunch, type LaunchKind } from "./launch-run"
import { foreignCpuLimitPercent, type RunResult } from "./result"
import { defaultBrowser } from "./session"
import { userCaseFixture } from "../user-case/fixture"

const count = z.coerce.number().int().nonnegative()
const dist = argumentValue("--dist", "")
const out = argumentValue("--out", "")
const pilot = Bun.argv.includes("--pilot")
const quiet = Bun.argv.includes("--quiet")
const frameRuns = count.parse(argumentValue("--runs", pilot ? "1" : "3"))

const counts: Record<LaunchKind, number> = {
  frames: frameRuns,
  memory: count.parse(argumentValue("--memory-runs", pilot ? "0" : String(frameRuns))),
  trace: count.parse(argumentValue("--trace-runs", pilot ? "0" : "1")),
}

const expectHz = argumentValue("--expect-hz", "")

// --fixture user-case: the 6-track project (tools/performance/user-case); default is the 30-track one.
const fixture = argumentValue("--fixture", "30-track") === "user-case" ? userCaseFixture : undefined
const browser = Bun.env.PERF_BROWSER ?? Bun.env.AGENT_BROWSER_EXECUTABLE_PATH ?? defaultBrowser

if (!path.isAbsolute(out)) throw new Error("--out must be an absolute directory.")

if (dist === "") throw new Error("--dist <client build directory> is required.")

// A run that shared the machine with other work (foreign CPU above the limit) is discarded and repeated, at most twice.
const maximumAttempts = 3

const runWithRetry = async (kind: LaunchKind, index: number) => {
  const outDirectory = path.join(out, `${kind}-${index}`)

  await mkdir(outDirectory, { recursive: true })

  for (let attempt = 1; ; attempt += 1) {
    const result = await runLaunch({
      dist, kind, browser, outDirectory, label: kind, expectHz: expectHz === "" ? undefined : Number(expectHz),
      passes: count.parse(argumentValue("--passes", pilot || kind === "trace" ? "1" : "2")), scale: pilot ? 0.4 : 1, fixture, memoryBlocks: count.parse(argumentValue("--memory-blocks", "1")), warmup: !pilot, screenshots: pilot || Bun.argv.includes("--screenshots"),
    })

    if (result.foreignCpuPercent <= foreignCpuLimitPercent || attempt === maximumAttempts) {
      await writeFile(path.join(outDirectory, "result.json"), JSON.stringify({ ...result, discardedAttempts: attempt - 1 }, null, 2))

      return result
    }

    console.error(`[discarded] ${kind}-${index} attempt ${attempt}: other processes used ${result.foreignCpuPercent.toFixed(0)}% of a core`)
  }
}

const summarize = (kind: LaunchKind, results: readonly RunResult[]) => {
  const names = Object.keys(results[0]?.metrics ?? {}).toSorted()

  console.log(`\n== ${kind}: ${results.length} run(s), ${results[0]?.hz} Hz, budget ${results[0]?.budgetMs.toFixed(2)} ms, ${results[0]?.platform}, memory = ${results[0]?.memoryKind}`)

  for (const name of names) {
    const values = results.map((result) => result.metrics[name] ?? Number.NaN)

    console.log(`${name.padEnd(42)} median ${median(values).toFixed(2).padStart(9)}   min ${Math.min(...values).toFixed(2).padStart(9)}   max ${Math.max(...values).toFixed(2).padStart(9)}`)
  }
}

// Waits up to 10 minutes for the 1-minute load average to fall to the limit (a build just before a run leaves it high), then refuses.
await quietLoadAverage()

const kinds: readonly LaunchKind[] = ["frames", "memory", "trace"]

for (const kind of kinds) {
  const results: RunResult[] = []

  for (let index = 1; index <= counts[kind]; index += 1) results.push(await runWithRetry(kind, index))

  if (!quiet && results.length > 0) summarize(kind, results)
}
