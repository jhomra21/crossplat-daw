#!/usr/bin/env bun
// Judge the stored runs of a finished comparison again with the current rules (after a rule change), without launching a browser.
// Usage: bun tools/performance/interactions/rejudge.ts <comparison directory> [--json]
// Reads every <side>-<kind>-<n>/result.json. Prints the metrics whose verdict differs from the stored report.json, then the result.
// Exit code 1 on FAIL or INVALID, like compare.ts.
import { readdir } from "node:fs/promises"
import path from "node:path"
import { median } from "../baseline/stats"
import { resultSchema } from "./result"
import { judge, overallResult, ruleFor, type Verdict } from "./stats"

const directory = Bun.argv[2] ?? ""

if (directory === "") throw new Error("Usage: rejudge.ts <comparison directory>")

const runs = await Promise.all((await readdir(directory)).flatMap((name) => {
  const match = /^(base|candidate)-(frames|memory|trace)-\d+$/.exec(name)

  return match === null ? [] : [Bun.file(path.join(directory, name, "result.json")).json().then((value) => ({ side: match[1], result: resultSchema.parse(value) }))]
}))

const budgetMs = runs[0]?.result.budgetMs ?? 1000 / 60
const invalid = new Set(runs.map(({ result }) => result.hz)).size > 1 ? ["the runs saw different refresh rates"] : []
const stored = new Map<string, Verdict | "few samples">((await Bun.file(path.join(directory, "report.json")).json()).rows.map((row: { metric: string; verdict: Verdict | "few samples" }) => [row.metric, row.verdict]))

const rows = [...new Set(runs.flatMap(({ result }) => Object.keys(result.metrics)))].toSorted().map((metric) => {
  const values = (side: string) => runs.flatMap((run) => run.side === side && run.result.metrics[metric] !== undefined ? [run.result.metrics[metric]] : [])
  const base = values("base")
  const candidate = values("candidate")
  const rule = ruleFor(metric, budgetMs)

  if (base.length < 3 || candidate.length < 3) return { metric, verdict: "few samples" as const, gated: false, line: "" }
  const judged = judge(base, candidate, rule)

  return { metric, verdict: judged.verdict, gated: rule.gated, line: `base ${median(base).toFixed(2)} cand ${median(candidate).toFixed(2)} shift ${judged.shift.toFixed(2)} limit ${judged.threshold.toFixed(2)}` }
})

for (const row of rows) {
  if (row.verdict !== "same" && row.verdict !== "few samples") console.log(`${row.gated ? "*" : " "}${row.metric.padEnd(40)} ${row.verdict.toUpperCase().padEnd(7)} ${row.line}${stored.get(row.metric) === row.verdict ? "" : `  (stored: ${stored.get(row.metric)})`}`)
}

const result = overallResult(rows, invalid)

const gatedWorse = rows.flatMap((row) => row.gated && row.verdict === "worse" ? [row.metric] : [])

console.log(`gated worse: ${gatedWorse.join(", ") || "none"}`)

console.log(`RESULT: ${result}`)

process.exit(result === "FAIL" || result === "INVALID" ? 1 : 0)
