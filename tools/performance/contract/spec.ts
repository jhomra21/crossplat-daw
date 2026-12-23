import path from "node:path"
import { z } from "zod"
import { devicesArchiveName, devicesProjectName } from "../30-track/devices-spec"
import { thirtyTrackArchiveName, thirtyTrackProjectName } from "../30-track/spec"

export const root = path.resolve(import.meta.dir, "../../..")

export const fixtureNames = ["30-track", "devices"] as const

export type FixtureName = (typeof fixtureNames)[number]

// An archive to import and the track and clip counts the editor shows once it is open.
export type Fixture = { archive: string; projectName: string; tracks: number; clips: number; rewindPlayingDrags?: boolean }

export const fixtures: Readonly<Record<FixtureName, Fixture>> = {
  "30-track": { archive: path.join(root, "tools/performance/fixtures", thirtyTrackArchiveName), projectName: thirtyTrackProjectName, tracks: 31, clips: 31 },
  devices: { archive: path.join(root, "tools/performance/fixtures", devicesArchiveName), projectName: devicesProjectName, tracks: 33, clips: 33 },
}

export const targets = ["web", "mac"] as const

export type Target = (typeof targets)[number]

export const argumentValue = (name: string, fallback: string) => {
  const index = Bun.argv.indexOf(name)

  return index === -1 ? fallback : (Bun.argv[index + 1] ?? fallback)
}

const positiveInteger = z.coerce.number().int().positive()

// --runs narrows both kinds; without it a set is 5 timing launches (3 opens each) and 3 window launches.
// --sets N records N sets interleaved into <out>/<--set-name>-1 ... -N (default name "before"); one set writes straight into <out>.
export const recordingOptions = (out: string) => {
  const runs = argumentValue("--runs", "")
  const sets = positiveInteger.parse(argumentValue("--sets", "1"))
  const name = argumentValue("--set-name", "before")

  return {
    timingRuns: positiveInteger.parse(runs || "5"),
    windowRuns: positiveInteger.parse(runs || "3"),
    directories: sets === 1 ? [out] : Array.from({ length: sets }, (_, index) => path.join(out, `${name}-${index + 1}`)),
  }
}

export const selectedFixtures = (): FixtureName[] => {
  const value = argumentValue("--fixture", "both")

  return value === "both" ? [...fixtureNames] : [z.enum(fixtureNames).parse(value)]
}

export const runKinds = ["timing", "window", "heap"] as const

export const runResultSchema = z.object({
  target: z.enum(targets),
  fixture: z.enum(fixtureNames),
  kind: z.enum(runKinds),
  run: z.number().int().nonnegative(),
  // Metrics of this run by name; every value is a finite number.
  metrics: z.record(z.string(), z.number().finite()),
  loadAverage1m: z.number().finite(),
  // CPU of all processes outside the app and harness trees over the run (over the 60 s window for window runs), see foreignCpuPercent.
  foreignCpuPercent: z.number().finite(),
  // Timing launches: one sample per open of the launch; other kinds: empty.
  opens: z.array(z.object({ openIndex: z.number().int().nonnegative(), openToReadyMs: z.number().finite() })),
  // Free-form evidence (marks, per-process tables, diagnostics) kept next to the numbers.
  detail: z.unknown(),
})

export type RunResult = z.infer<typeof runResultSchema>

export type DiscardedRun = { file: string; kind: RunResult["kind"]; run: number; reason: string }

// Everything one set recorded for one fixture: the runs that count and the launches thrown away.
export type SetRecording = { results: RunResult[]; discarded: DiscardedRun[] }

// Which metrics decide pass/fail (owner decision 2026-12-11 and plan section 1.2). Everything else is reported only.
export const primaryMetrics: Readonly<Record<Target, readonly string[]>> = {
  web: ["openToReadyMs", "footprintPlayingRendererMb", "cpuPlayingRendererGpuPercent"],
  mac: ["openToReadyMs", "footprintPlayingTotalMb", "cpuPlayingTotalPercent"],
}

// Metrics that must be exactly zero in every run of a set.
export const zeroGates: Readonly<Record<Target, readonly string[]>> = {
  web: [],
  mac: ["deadlineMisses", "rejectedBlocks", "workletFaults"],
}

export const summaryFile = z.object({
  measuredAtEpochMs: z.number(),
  smoke: z.boolean(),
  commit: z.string(),
  machine: z.string(),
  fixtureSha256: z.record(z.string(), z.string()),
  sets: z.array(z.object({
    target: z.enum(targets),
    fixture: z.enum(fixtureNames),
    runs: z.number(),
    loadAverage1m: z.array(z.number()),
    metrics: z.record(z.string(), z.object({
      values: z.array(z.number()), median: z.number(), min: z.number(), max: z.number(), spread: z.number(), iqr: z.number(), valid: z.boolean(),
    })),
    openToReadyMedianByIndex: z.array(z.number()),
    foreignCpuLimitPercent: z.number(),
    keptOverForeignLimit: z.number(),
    discarded: z.array(z.object({ file: z.string(), kind: z.enum(runKinds), run: z.number(), reason: z.string() })),
    zeroGates: z.record(z.string(), z.number()),
    valid: z.boolean(),
  })),
})

export type SummaryFile = z.infer<typeof summaryFile>
