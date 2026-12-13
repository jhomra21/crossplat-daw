import { describe, expect, test } from "bun:test"
import { compareSummaries } from "./gate"
import type { SummaryFile } from "./spec"

const metric = (median: number) => ({ values: [median], median, min: median, max: median, spread: 0, iqr: 0, valid: true })

const summary = (values: { ready: number; memory: number; cpu: number; misses?: number; drift?: number }): SummaryFile => ({
  measuredAtEpochMs: 0,
  smoke: false,
  commit: "x",
  machine: "m",
  fixtureSha256: {},
  sets: [{
    target: "mac",
    fixture: "30-track",
    runs: 1,
    foreignCpuLimitPercent: 100,
    keptOverForeignLimit: 0,
    discarded: [],
    openToReadyMedianByIndex: [],
    loadAverage1m: [0.5],
    metrics: { openToReadyMs: metric(values.ready), footprintPlayingTotalMb: metric(values.memory), cpuPlayingTotalPercent: metric(values.cpu), audioClockDriftMs: metric(values.drift ?? 0) },
    zeroGates: { deadlineMisses: values.misses ?? 0, rejectedBlocks: 0, workletFaults: 0 },
    valid: true,
  }],
})

const before = summary({ ready: 4000, memory: 2000, cpu: 100 })
const befores = [[before], [before]]

describe("compareSummaries", () => {
  test("passes at exactly half and with no native misses", () => {
    expect(compareSummaries(befores, [summary({ ready: 2000, memory: 1000, cpu: 50 })]).pass).toBe(true)
  })

  test("fails a metric above half", () => {
    const result = compareSummaries(befores, [summary({ ready: 2001, memory: 1000, cpu: 50 })])
    expect(result.pass).toBe(false)
    expect(result.failures).toHaveLength(1)
  })

  test("fails on a deadline miss even when everything is faster", () => {
    expect(compareSummaries(befores, [summary({ ready: 100, memory: 100, cpu: 5, misses: 1 })]).pass).toBe(false)
  })

  test("fails when clock drift exceeds 70 ms", () => {
    expect(compareSummaries(befores, [summary({ ready: 100, memory: 100, cpu: 5, drift: 71 })]).pass).toBe(false)
  })

  test("rejects smoke output", () => {
    expect(compareSummaries(befores, [{ ...summary({ ready: 100, memory: 100, cpu: 5 }), smoke: true }]).pass).toBe(false)
  })

  test("fails when the after set is not valid", () => {
    const [set] = summary({ ready: 100, memory: 100, cpu: 5 }).sets
    const invalid = { ...summary({ ready: 100, memory: 100, cpu: 5 }), sets: set ? [{ ...set, valid: false }] : [] }
    const result = compareSummaries(befores, [invalid])

    expect(result.pass).toBe(false)
    expect(result.failures[0]).toContain("interquartile range")
  })

  test("fails when no stored before exists", () => {
    expect(compareSummaries([[], []], [before]).pass).toBe(false)
  })

  test("needs both before sets", () => {
    const result = compareSummaries([[before]], [summary({ ready: 100, memory: 100, cpu: 5 })])

    expect(result.pass).toBe(false)
    expect(result.failures[0]).toContain("2 before sets")
  })

  test("fails when one before set lacks the fixture", () => {
    expect(compareSummaries([[before], []], [summary({ ready: 100, memory: 100, cpu: 5 })]).pass).toBe(false)
  })

  test("the before value of a metric is the median of the two before medians", () => {
    const fast = summary({ ready: 3000, memory: 2000, cpu: 100 })
    const slow = summary({ ready: 5000, memory: 2000, cpu: 100 })

    expect(compareSummaries([[fast], [slow]], [summary({ ready: 2000, memory: 1000, cpu: 50 })]).rows[0]).toMatchObject({ metric: "openToReadyMs", before: 4000, pass: true })
    expect(compareSummaries([[fast], [slow]], [summary({ ready: 2001, memory: 1000, cpu: 50 })]).pass).toBe(false)
  })
})
