import { expect, test } from "bun:test"
import { foreignCpuLimitPercent } from "./protocol"
import type { RunResult } from "./spec"
import { summarizeRuns } from "./summary"

const timing = (run: number, opens: readonly number[], foreignCpuPercent = 5): RunResult => ({
  target: "web",
  fixture: "30-track",
  kind: "timing",
  run,
  metrics: { pageLoadToEditorInteractiveMs: 900 },
  loadAverage1m: 1.2,
  foreignCpuPercent,
  opens: opens.map((openToReadyMs, openIndex) => ({ openIndex, openToReadyMs })),
  detail: null,
})

const window = (run: number, foreignCpuPercent = 5): RunResult => ({
  target: "web",
  fixture: "30-track",
  kind: "window",
  run,
  metrics: { footprintPlayingRendererMb: 500, cpuPlayingRendererGpuPercent: 40 },
  loadAverage1m: 1.2,
  foreignCpuPercent,
  opens: [],
  detail: null,
})

test("the primary open to ready uses first opens only; later opens are the repeat metric, and every position keeps its median", () => {
  const set = summarizeRuns("web", "30-track", { results: [timing(1, [300, 200, 210]), timing(2, [320, 190, 200]), window(1)], discarded: [] })

  expect(set.metrics.openToReadyMs?.values).toEqual([300, 320])
  expect(set.metrics.openToReadyRepeatMs?.values).toEqual([200, 210, 190, 200])
  expect(set.openToReadyMedianByIndex).toEqual([310, 195, 205])
  expect(set.metrics.pageLoadToEditorInteractiveMs?.values).toEqual([900, 900])
  expect(set.foreignCpuLimitPercent).toBe(foreignCpuLimitPercent)
  expect(set.loadAverage1m).toEqual([1.2, 1.2, 1.2])
})

test("a set's validity follows the first-open metric, not the repeat opens", () => {
  const repeatsScatter = { results: [timing(1, [200, 100, 300]), timing(2, [200, 400, 100]), timing(3, [200, 150, 350]), window(1)], discarded: [] }
  const firstsScatter = { results: [timing(1, [100, 200, 200]), timing(2, [200, 200, 200]), timing(3, [300, 200, 200]), timing(4, [100, 200, 200]), window(1)], discarded: [] }

  expect(summarizeRuns("web", "30-track", repeatsScatter).valid).toBe(true)
  expect(summarizeRuns("web", "30-track", firstsScatter).valid).toBe(false)
})

test("discarded runs are listed with their reason", () => {
  const discarded = [{ file: "discarded-timing-1.json", kind: "timing" as const, run: 1, reason: "warm-up" }]
  const set = summarizeRuns("web", "30-track", { results: [timing(1, [200, 200, 200]), window(1)], discarded })

  expect(set.discarded).toEqual(discarded)
})

test("a kept run that still exceeded the foreign CPU limit makes the set invalid", () => {
  const steady = { results: [timing(1, [200, 200, 200]), window(1)], discarded: [] }
  const noisy = { results: [timing(1, [200, 200, 200]), window(1, foreignCpuLimitPercent + 1)], discarded: [] }

  expect(summarizeRuns("web", "30-track", steady).valid).toBe(true)
  expect(summarizeRuns("web", "30-track", noisy)).toMatchObject({ valid: false, keptOverForeignLimit: 1 })
})
