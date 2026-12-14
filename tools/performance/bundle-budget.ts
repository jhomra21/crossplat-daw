#!/usr/bin/env bun
// Checks the production bundle (run `bun run build` first) against tools/performance/bundle-budget.json.
// Usage: bun tools/performance/bundle-budget.ts [--report <file.json>]   (--report also writes the measured sizes)
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { budgetFailure, budgetSchema, buildBundleReport } from "./bundle-report"

const root = path.resolve(import.meta.dir, "../..")
const reportIndex = Bun.argv.indexOf("--report")
const report = await buildBundleReport(path.join(root, "dist/client"))
const budget = budgetSchema.parse(JSON.parse(await readFile(path.join(import.meta.dir, "bundle-budget.json"), "utf8")))

if (reportIndex !== -1) await writeFile(path.resolve(Bun.argv[reportIndex + 1] ?? ""), `${JSON.stringify(report, null, 2)}\n`)

const kb = (bytes: number) => `${(bytes / 1000).toFixed(1)} kB`

console.log(`entry ${report.entry.file}: ${kb(report.entry.bytes)} raw, ${kb(report.entry.gzipBytes)} gzip`)

console.log(`entry graph (${report.entryGraph.files.length} files): ${kb(report.entryGraph.bytes)} raw, ${kb(report.entryGraph.gzipBytes)} gzip`)

console.log(`all assets (${report.total.files} files): ${kb(report.total.bytes)} raw, ${kb(report.total.gzipBytes)} gzip`)

const failure = budgetFailure(report, budget)

if (failure) {
  console.error(failure)
  process.exit(1)
}
