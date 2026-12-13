import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { summarizeSet } from "./stats"
import { recordingStatus } from "./status"

// Values of a real mac 30-track set (2026-12-12-8b82f99, before-1), trimmed to the metrics that exercised the bug: zero-gate metrics.
const realMacSummary = {
  measuredAtEpochMs: 1797129524766,
  smoke: false,
  commit: "8b82f99fb96eda5daddca8ee77d8e0f62d9e4d62",
  machine: "Apple M3 Pro, 12 CPUs, 18 GB RAM, darwin 27.2.0",
  fixtureSha256: { "30-track": "45bc5a435236cd93e4f74b9c888a13dd7255ba79a988446601dcbc9fa2cde331" },
  sets: [{
    target: "mac",
    fixture: "30-track",
    runs: 9,
    loadAverage1m: [2.2, 2.6],
    metrics: {
      cpuPlayingTotalPercent: summarizeSet([78.76450793391402, 73.76946036552681, 73.36144433293842]),
      deadlineMisses: summarizeSet([0, 0, 0]),
      rejectedBlocks: summarizeSet([0, 0, 0]),
      workletFaults: summarizeSet([0, 0, 0]),
      openToReadyMs: summarizeSet([218.1, 215.2, 133.3]),
    },
    openToReadyMedianByIndex: [218.1, 215.7, 225.3],
    foreignCpuLimitPercent: 100,
    keptOverForeignLimit: 0,
    discarded: [{ file: "discarded-timing-1.json", kind: "timing", run: 0, reason: "warm-up" }],
    zeroGates: { deadlineMisses: 0, rejectedBlocks: 0, workletFaults: 0 },
    valid: false,
  }],
}

test("a summary with all-zero gate metrics is read and its set validity reported", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "record-status-"))

  try {
    await mkdir(path.join(out, "before-1"))
    await writeFile(path.join(out, "before-1", "summary-mac.json"), JSON.stringify(realMacSummary))
    const status = await recordingStatus({ out, startedAt: "2026-12-12T10:00:00Z", webExit: "0", macExit: "" })

    expect(status.exitCodes).toEqual({ web: 0, mac: null })
    expect(status.sets).toEqual([{ directory: path.join(out, "before-1"), target: "mac", fixture: "30-track", valid: false }])
  } finally {
    await rm(out, { recursive: true })
  }
})
