import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { cpus, loadavg, release, totalmem } from "node:os"
import path from "node:path"
import { fixtures, root, type FixtureName, type SetRecording, type SummaryFile, type Target } from "./spec"
import { smokeRun } from "./machine"
import { summarizeRuns } from "./summary"

const lookupTimeoutMs = 10_000

const unavailable = "unavailable (failed or timed out)"

const commandOutput = async (command: readonly string[], cwd: string) => {
  try {
    const child = Bun.spawn([...command], { cwd, stdout: "pipe", stderr: "ignore", timeout: lookupTimeoutMs })
    const output = await new Response(child.stdout).text()

    return (await child.exited) === 0 ? output.trim() : unavailable
  } catch {
    return unavailable
  }
}

// sha256 of the fixture archive each set actually opened; the 30-track archive is not byte-reproducible, so its hash is part of the evidence.
const fixtureHash = async (name: FixtureName) => {
  try {
    return createHash("sha256").update(await readFile(fixtures[name].archive, { signal: AbortSignal.timeout(lookupTimeoutMs) })).digest("hex")
  } catch {
    return unavailable
  }
}

// Read once when a recording starts, so writing the summary at the end touches no external command that could hang.
export const readRecordingContext = async (names: readonly FixtureName[]) => {
  const model = await commandOutput(["/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string"], root)

  return {
    commit: await commandOutput(["git", "rev-parse", "HEAD"], root),
    machine: `${model}, ${cpus().length} CPUs, ${Math.round(totalmem() / 1024 ** 3)} GB RAM, darwin ${release()}, load average at recording start ${loadavg().map((value) => value.toFixed(2)).join(" ")}`,
    fixtureSha256: Object.fromEntries(await Promise.all(names.map(async (name) => [name, await fixtureHash(name)]))),
  }
}

export type RecordingContext = Awaited<ReturnType<typeof readRecordingContext>>

export const writeSummary = async (outDirectory: string, target: Target, context: RecordingContext, recordings: ReadonlyMap<FixtureName, SetRecording>) => {
  const summary: SummaryFile = {
    measuredAtEpochMs: Date.now(),
    smoke: smokeRun,
    ...context,
    sets: [...recordings].map(([fixture, recording]) => summarizeRuns(target, fixture, recording)),
  }

  await writeFile(path.join(outDirectory, `summary-${target}.json`), JSON.stringify(summary, null, 2))
  console.log(JSON.stringify(summary.sets.map((set) => ({ target: set.target, fixture: set.fixture, valid: set.valid, discarded: set.discarded.length, gates: set.zeroGates, medians: Object.fromEntries(Object.entries(set.metrics).map(([name, entry]) => [name, Number(entry.median.toFixed(2))])) })), null, 2))

  return summary
}
