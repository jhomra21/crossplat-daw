#!/usr/bin/env bun
// Base build against candidate build on this machine, alternating A B A B so drift and warm caches hit both the same way.
// Usage: bun tools/performance/interactions/compare.ts --base <client dir> --candidate <client dir> --out <absolute directory>
//   [--pairs 3] [--memory-pairs <pairs>] [--trace-pairs 3] [--passes 1] [--expect-hz 120] [--resume]
// Exit code 1 when the candidate is clearly worse on a gated metric, 0 otherwise. Never reads a stored baseline.
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { median } from "../baseline/stats"
import { quietLoadAverage } from "../contract/machine"
import { argumentValue } from "../contract/spec"
import { runLaunch, type LaunchKind } from "./launch-run"
import { foreignCpuLimitPercent, resultSchema, type RunResult } from "./result"
import { defaultBrowser } from "./session"
import { judge, ruleFor, type Verdict } from "./stats"

const count = z.coerce.number().int().positive()
const side = { base: argumentValue("--base", ""), candidate: argumentValue("--candidate", "") }
const out = argumentValue("--out", "")
const pairs = count.parse(argumentValue("--pairs", "3"))
const memoryPairs = z.coerce.number().int().nonnegative().parse(argumentValue("--memory-pairs", String(pairs)))
const tracePairs = z.coerce.number().int().nonnegative().parse(argumentValue("--trace-pairs", "3"))

// Measured passes per frame run; every run also does one discarded warm-up pass.
const passes = count.parse(argumentValue("--passes", "1"))
const expectHz = argumentValue("--expect-hz", "")
const browser = Bun.env.PERF_BROWSER ?? Bun.env.AGENT_BROWSER_EXECUTABLE_PATH ?? defaultBrowser
const resume = Bun.argv.includes("--resume")
const minimumSamples = 3
const maximumAttempts = 3

if (!path.isAbsolute(out)) throw new Error("--out must be an absolute directory.")

if (side.base === "" || side.candidate === "") throw new Error("--base and --candidate are required.")

if (pairs < minimumSamples || (memoryPairs > 0 && memoryPairs < minimumSamples) || (tracePairs > 0 && tracePairs < minimumSamples)) throw new Error(`Each kind needs at least ${minimumSamples} pairs, or 0 to skip it.`)

type Side = keyof typeof side

const launchOnce = (which: Side, kind: LaunchKind, label: string, shortRun: boolean) => runLaunch({
  dist: side[which], kind, browser, outDirectory: path.join(out, label), label: kind, expectHz: expectHz === "" ? undefined : Number(expectHz),
  passes: kind === "trace" || shortRun ? 1 : passes, scale: shortRun ? 0.4 : 1, warmup: !shortRun, screenshots: false,
})

// A run that shared the machine with other work is thrown away and repeated.
const launch = async (which: Side, kind: LaunchKind, label: string) => {
  await mkdir(path.join(out, label), { recursive: true })
  const stored = Bun.file(path.join(out, label, "result.json"))

  // --resume reuses the runs an interrupted comparison already finished.
  if (resume && await stored.exists()) return { result: resultSchema.parse(await stored.json()), disturbed: false }

  for (let attempt = 1; ; attempt += 1) {
    const result = await launchOnce(which, kind, label, false)

    if (result.foreignCpuPercent <= foreignCpuLimitPercent || attempt === maximumAttempts) {
      await writeFile(path.join(out, label, "result.json"), JSON.stringify({ ...result, discardedAttempts: attempt - 1 }, null, 2))

      return { result, disturbed: result.foreignCpuPercent > foreignCpuLimitPercent }
    }

    console.error(`[discarded] ${label} attempt ${attempt}: other processes used ${result.foreignCpuPercent.toFixed(0)}% of a core`)
  }
}

await quietLoadAverage()

const samples: Record<Side, RunResult[]> = { base: [], candidate: [] }
const disturbedRuns: string[] = []
const order: readonly Side[] = ["base", "candidate"]

// File caches and the first JIT of a fresh profile favour whoever runs second; one short unrecorded run of each side comes first.
for (const which of order) {
  console.log(`[warm-up] ${which}`)
  await mkdir(path.join(out, `warmup-${which}`), { recursive: true })
  await launchOnce(which, "frames", `warmup-${which}`, true).catch((error) => { throw new Error(`Warm-up of ${which} failed: ${error instanceof Error ? error.message : String(error)}`) })
}

const plan: { kind: LaunchKind; index: number }[] = []

for (let index = 1; index <= pairs; index += 1) plan.push({ kind: "frames", index })

for (let index = 1; index <= memoryPairs; index += 1) plan.push({ kind: "memory", index })

for (let index = 1; index <= tracePairs; index += 1) plan.push({ kind: "trace", index })

for (const { kind, index } of plan) {
  for (const which of order) {
    console.log(`[run] ${kind} ${index} ${which}`)
    const { result, disturbed } = await launch(which, kind, `${which}-${kind}-${index}`)

    samples[which].push(result)

    if (disturbed) disturbedRuns.push(`${which}-${kind}-${index}`)
  }
}

// ---- report ----

const all = [...samples.base, ...samples.candidate]
const hzValues = new Set(all.map((result) => result.hz))
const invalid: string[] = []

if (hzValues.size > 1) invalid.push(`the runs saw different refresh rates: ${[...hzValues].join(", ")} Hz`)

if (disturbedRuns.length > 0) invalid.push(`runs disturbed by other work after ${maximumAttempts} attempts: ${disturbedRuns.join(", ")}`)

const budgetMs = all[0]?.budgetMs ?? 1000 / 60

type Row = { metric: string; base: number[]; candidate: number[]; verdict: Verdict | "few samples"; gated: boolean; shift: number; threshold: number }

const metricNames = [...new Set(all.flatMap((result) => Object.keys(result.metrics)))].toSorted()

const rows: Row[] = metricNames.map((metric) => {
  const values = (which: Side) => samples[which].flatMap((result) => {
    const value = result.metrics[metric]

    return value === undefined ? [] : [value]
  })

  const base = values("base")
  const candidate = values("candidate")
  const rule = ruleFor(metric, budgetMs)

  if (base.length < minimumSamples || candidate.length < minimumSamples) return { metric, base, candidate, verdict: "few samples", gated: false, shift: 0, threshold: 0 }
  const judged = judge(base, candidate, rule)

  return { metric, base, candidate, verdict: judged.verdict, gated: rule.gated, shift: judged.shift, threshold: judged.threshold }
})

const spread = (values: readonly number[]) => `${Math.min(...values).toFixed(2)}..${Math.max(...values).toFixed(2)}`
const label = (verdict: Row["verdict"]) => verdict === "worse" ? "WORSE" : verdict === "better" ? "better" : verdict === "same" ? "no clear difference" : "too few samples"

const lines = rows.map((row) => `${(row.gated ? "*" : " ") + row.metric.padEnd(40)} base ${median(row.base).toFixed(2).padStart(9)} [${spread(row.base)}]  cand ${median(row.candidate).toFixed(2).padStart(9)} [${spread(row.candidate)}]  shift ${row.shift.toFixed(2).padStart(8)} (limit ${row.threshold.toFixed(2)})  ${label(row.verdict)}`)

const regressions = rows.filter((row) => row.gated && row.verdict === "worse")
const improvements = rows.filter((row) => row.gated && row.verdict === "better")
const result = invalid.length > 0 ? "INVALID" : regressions.length > 0 ? "FAIL" : improvements.length > 0 ? "IMPROVED" : "NO CLEAR DIFFERENCE"

const header = [
  `base:      ${side.base}`,
  `candidate: ${side.candidate}`,
  `${samples.base.length} runs per side (${pairs} frames, ${memoryPairs} memory, ${tracePairs} trace), alternating base/candidate; display ${[...hzValues].join("/")} Hz (budget ${budgetMs.toFixed(2)} ms); ${process.platform}, memory = ${all[0]?.memoryKind}`,
  "* = gated metric. A shift counts only when it exceeds 1.5 x the larger run-to-run range and the metric's floor.",
]

const report = [...header, "", ...lines, "", ...invalid.map((reason) => `INVALID: ${reason}`), `worse: ${regressions.map((row) => row.metric).join(", ") || "none"}`, `better: ${improvements.map((row) => row.metric).join(", ") || "none"}`, `RESULT: ${result}`].join("\n")


await writeFile(path.join(out, "report.txt"), report)

await writeFile(path.join(out, "report.json"), JSON.stringify({ result, invalid, rows }, null, 2))

console.log(report)

process.exit(result === "FAIL" || result === "INVALID" ? 1 : 0)
