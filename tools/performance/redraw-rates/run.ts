// Runs the four redraw-rate scenarios, three fresh browser processes each, then analyzes every trace.
// Usage: bun tools/performance/redraw-rates/run.ts --out <directory> [--runs 3]
// Refuses to start while the 1-minute load average is 4.0 or more (redraw-rates-2026-12-17 README, Method). Checked once at the start: the runs' own browsers raise the average. Each run's .info.json records loadAtStart.
import { loadavg } from "node:os"
import path from "node:path"
import { z } from "zod"
import { argumentValue } from "../contract/spec"

const outDirectory = path.resolve(argumentValue("--out", ""))
const runs = z.coerce.number().int().positive().parse(argumentValue("--runs", "3"))
const here = import.meta.dir

const scenarios = [
  { name: "30track-plain", fixture: "30-track", scenario: "plain" },
  { name: "devices-plain", fixture: "devices", scenario: "plain" },
  { name: "devices-panel", fixture: "devices", scenario: "panel" },
  { name: "devices-hidden", fixture: "devices", scenario: "hidden" },
]

const bun = async (script: string, args: string[]) => {
  const child = Bun.spawn(["bun", path.join(here, script), ...args], { stdout: "inherit", stderr: "inherit" })

  if (await child.exited !== 0) throw new Error(`${script} failed`)
}

const startLoad = loadavg()[0] ?? 0

if (startLoad >= 4) throw new Error(`1-minute load average is ${startLoad.toFixed(2)}; wait for it to drop below 4.0.`)

const names: string[] = []

for (const [index] of Array.from({ length: runs }).entries()) {
  for (const { name, fixture, scenario } of scenarios) {
    const run = `${name}-${index + 1}`

    await bun("measure.ts", ["--fixture", fixture, "--scenario", scenario, "--out", outDirectory, "--name", run])
    await bun("analyze.ts", [outDirectory, run])
    names.push(run)
  }
}

await bun("steady.ts", [outDirectory, ...names])

await bun("threads.ts", [outDirectory, ...names])
