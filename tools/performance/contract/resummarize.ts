#!/usr/bin/env bun
// bun tools/performance/contract/resummarize.ts --resummarize <out dir> <recording dir>
// Rebuilds summary-<target>.json from the stored run files with the current rules, without measuring. <recording dir> is one set
// directory or a parent holding before-1, before-2, ...; the same layout is written below <out dir>, the originals are not touched.
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { fixtureNames, runResultSchema, targets, type RunResult, type SummaryFile } from "./spec"
import { summarizeRuns } from "./summary"
import { summaryDirectories, summaryNames } from "./summary-files"

// Only what the stored summary contributes: the recording context and which launches were discarded. Its numbers are recomputed, and
// are not parsed, because recordings made before the zero-spread fix hold null where a number belongs.
const storedSummary = z.object({
  measuredAtEpochMs: z.number(),
  smoke: z.boolean(),
  commit: z.string(),
  machine: z.string(),
  fixtureSha256: z.record(z.string(), z.string()),
  sets: z.array(z.object({
    target: z.enum(targets),
    fixture: z.enum(fixtureNames),
    discarded: z.array(z.object({ file: z.string(), kind: z.enum(["timing", "window", "heap"]), run: z.number(), reason: z.string() })),
  })),
})

const runFile = /^(timing|window|heap)-(\d+)\.json$/

const kindOrder = ["timing", "window", "heap"]

const readRuns = async (directory: string): Promise<RunResult[]> => {
  const names = (await readdir(directory)).filter((name) => runFile.test(name))
  const runs = await Promise.all(names.map(async (name) => runResultSchema.parse(JSON.parse(await readFile(path.join(directory, name), "utf8")))))

  return runs.toSorted((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || a.run - b.run)
}

export const resummarizeDirectory = async (source: string, destination: string) => {
  await mkdir(destination, { recursive: true })

  for (const name of await summaryNames(source)) {
    const stored = storedSummary.parse(JSON.parse(await readFile(path.join(source, name), "utf8")))

    const sets = await Promise.all(stored.sets.map(async (set) => summarizeRuns(set.target, set.fixture, { results: await readRuns(path.join(source, `${set.target}-${set.fixture}`)), discarded: set.discarded })))
    const summary: SummaryFile = { measuredAtEpochMs: stored.measuredAtEpochMs, smoke: stored.smoke, commit: stored.commit, machine: stored.machine, fixtureSha256: stored.fixtureSha256, sets }

    await writeFile(path.join(destination, name), JSON.stringify(summary, null, 2))
  }
}

export const resummarize = async (recording: string, out: string) => {
  const directories = await summaryDirectories(recording)
  await Promise.all(directories.map((directory) => resummarizeDirectory(directory, path.join(out, path.relative(recording, directory)))))

  return directories.map((directory) => path.join(out, path.relative(recording, directory)))
}

if (import.meta.main) {
  const out = Bun.argv[Bun.argv.indexOf("--resummarize") + 1]
  const recording = Bun.argv.at(-1)

  if (!out || !recording || out === recording) throw new Error("usage: resummarize.ts --resummarize <out dir> <recording dir>")
  console.log((await resummarize(path.resolve(recording), path.resolve(out))).join("\n"))
}
