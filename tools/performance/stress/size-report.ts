#!/usr/bin/env bun
// Prints what each project contains, its disk and memory estimate, and which engine limits it is predicted to reach. Reads no audio and starts nothing.
import { estimateBudget } from "./budget"
import { expectedPlayback, predictLimits } from "./limits"
import { assertPlanCoverage, planCounts, planProject } from "./plan"
import { allSpecs } from "./spec"

const mib = (bytes: number) => Math.round(bytes / 1024 ** 2)

for (const spec of allSpecs) {
  const plan = planProject(spec)
  assertPlanCoverage(plan)
  const budget = estimateBudget(plan)
  const refused = expectedPlayback(plan)
  const nearest = predictLimits(plan).toSorted((a, b) => b.measured / b.limit - a.measured / a.limit).slice(0, 3)

  console.log(JSON.stringify({
    id: spec.id, ...planCounts(plan),
    wavMiB: mib(budget.wavBytes), archiveMiB: mib(budget.archiveBytes), peakDiskMiB: mib(budget.peakDiskBytes), decodedMiB: mib(budget.decodedAudioBytes),
    expectedPlayback: refused.length === 0 ? "plays" : "REFUSED",
    exceeded: refused.map((reading) => `${reading.id} ${reading.measured}/${reading.limit}`),
    nearest: nearest.map((reading) => `${reading.id} ${reading.measured}/${reading.limit}`),
  }))
}
