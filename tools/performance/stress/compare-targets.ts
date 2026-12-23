#!/usr/bin/env bun
// Usage: bun tools/performance/stress/compare-targets.ts --web <dir> --desktop <dir> --out <absolute dir>
// Each dir holds <size>/<kind>-<n>/result.json as written by the interactions harness for that target. This puts the two side by side per
// size and metric and labels where a slow result appears. It never judges one target against the other's baseline: build comparisons
// (master against release-fixes) stay inside one target, and memory and CPU are shown but never differenced across targets.
import { mkdir, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { argumentValue } from "../contract/spec"
import { resultSchema } from "../interactions/result"
import { median } from "../baseline/stats"

const web = argumentValue("--web", "")
const desktop = argumentValue("--desktop", "")
const out = argumentValue("--out", "")

if (!path.isAbsolute(out) || !path.isAbsolute(web) || !path.isAbsolute(desktop)) throw new Error("--web, --desktop and --out must be absolute directories.")

const load = async (root: string) => {
  const bySize = new Map<string, Map<string, number[]>>()

  for (const size of await readdir(root).catch(() => [])) {
    const metrics = new Map<string, number[]>()

    for (const run of await readdir(path.join(root, size)).catch(() => [])) {
      const file = Bun.file(path.join(root, size, run, "result.json"))

      if (!(await file.exists())) continue

      for (const [name, value] of Object.entries(resultSchema.parse(await file.json()).metrics)) metrics.set(name, [...(metrics.get(name) ?? []), value])
    }

    bySize.set(size, metrics)
  }

  return bySize
}

// A frame interval over the target's own budget: 1.5 x the display interval, the harness's definition of an over-budget frame (stats.ts overBudgetFactor).
// Share-over-budget above this means "slow" here; the limit is the harness's, not new.
const slowShare = 0.03

const lines: string[] = ["size | metric | web | desktop | where it is slow"]
const rows: { size: string; metric: string; web: number | undefined; desktop: number | undefined; slow: string }[] = []
const [webResults, desktopResults] = await Promise.all([load(web), load(desktop)])

for (const size of [...new Set([...webResults.keys(), ...desktopResults.keys()])].toSorted()) {
  const names = new Set([...(webResults.get(size)?.keys() ?? []), ...(desktopResults.get(size)?.keys() ?? [])])

  for (const metric of [...names].toSorted()) {
    const webValue = median(webResults.get(size)?.get(metric) ?? [])
    const desktopValue = median(desktopResults.get(size)?.get(metric) ?? [])
    const present = (value: number) => Number.isFinite(value) ? value : undefined
    const isShare = metric.endsWith(".overBudgetShare")
    const webSlow = isShare && webValue > slowShare
    const desktopSlow = isShare && desktopValue > slowShare
    const slow = !isShare ? "" : webSlow && desktopSlow ? "both (shared UI code)" : webSlow ? "web only (browser engine or shell)" : desktopSlow ? "desktop only (native host or Electron shell)" : "neither"

    rows.push({ size, metric, web: present(webValue), desktop: present(desktopValue), slow })
    lines.push(`${size} | ${metric} | ${present(webValue)?.toFixed(3) ?? "-"} | ${present(desktopValue)?.toFixed(3) ?? "-"} | ${slow}`)
  }
}

await mkdir(out, { recursive: true })

await writeFile(path.join(out, "target-comparison.txt"), lines.join("\n") + "\n")

await writeFile(path.join(out, "target-comparison.json"), JSON.stringify(rows, null, 2))

console.log(lines.join("\n"))
