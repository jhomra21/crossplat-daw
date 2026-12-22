#!/usr/bin/env bun
// Prints what each project contains and its disk and memory estimate. Reads no audio and starts nothing.
import { estimateBudget } from "./budget"
import { assertPlanCoverage, planCounts, planProject } from "./plan"
import { allSpecs } from "./spec"

const mib = (bytes: number) => Math.round(bytes / 1024 ** 2)

for (const spec of allSpecs) {
  const plan = planProject(spec)
  assertPlanCoverage(plan)
  const budget = estimateBudget(plan)
  console.log(JSON.stringify({ id: spec.id, ...planCounts(plan), wavMiB: mib(budget.wavBytes), archiveMiB: mib(budget.archiveBytes), peakDiskMiB: mib(budget.peakDiskBytes), decodedMiB: mib(budget.decodedAudioBytes) }))
}
