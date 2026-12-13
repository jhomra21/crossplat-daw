#!/usr/bin/env bun
// bun run perf:gate -- --before <dir> --before <dir> --after <dir>
// --before takes a directory with summary-*.json (one before set) or a parent such as <out> holding before-1 and before-2; give it twice or give the parent.
import path from "node:path"
import { compareSummaries } from "./gate"
import { argumentValue } from "./spec"
import { readSummaries, summaryDirectories } from "./summary-files"

const beforeArguments = Bun.argv.flatMap((value, index) => Bun.argv[index - 1] === "--before" ? [path.resolve(value)] : [])
const beforeDirectories = (await Promise.all(beforeArguments.map(summaryDirectories))).flat()

if (beforeDirectories.length === 0) throw new Error("No summary-*.json in the --before directories.")

const after = path.resolve(argumentValue("--after", ""))
const afterSummaries = await readSummaries(after)

if (afterSummaries.length === 0) throw new Error(`No summary-*.json in ${after}`)

const result = compareSummaries(await Promise.all(beforeDirectories.map(readSummaries)), afterSummaries)

for (const row of result.rows) console.log(`${row.pass ? "PASS" : "FAIL"} ${row.target}/${row.fixture} ${row.metric}: before ${row.before.toFixed(1)} after ${row.after.toFixed(1)} (${(row.ratio * 100).toFixed(0)}%)`)

for (const failure of result.failures) console.log(`FAIL ${failure}`)

console.log(result.pass ? "perf:gate PASS" : "perf:gate FAIL")

process.exit(result.pass ? 0 : 1)
