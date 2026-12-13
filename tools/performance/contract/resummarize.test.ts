import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { resummarize } from "./resummarize"
import { summaryFile, type RunResult } from "./spec"

const run = (kind: RunResult["kind"], n: number, metrics: Record<string, number>, opens: readonly number[] = []): RunResult => ({
  target: "mac", fixture: "30-track", kind, run: n, metrics, loadAverage1m: 1, foreignCpuPercent: 5, detail: null,
  opens: opens.map((openToReadyMs, openIndex) => ({ openIndex, openToReadyMs })),
})

test("rebuilds a recording written before the zero-spread fix, with first opens as the primary metric, into a new directory", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "resummarize-"))

  try {
    const source = path.join(root, "recording")
    const set = path.join(source, "before-1")
    await mkdir(path.join(set, "mac-30-track"), { recursive: true })

    const runs = [
      run("timing", 1, { pageLoadToEditorInteractiveMs: 900 }, [218, 215, 133]),
      run("timing", 2, { pageLoadToEditorInteractiveMs: 900 }, [228, 212, 135]),
      run("window", 1, { footprintPlayingTotalMb: 2000, cpuPlayingTotalPercent: 70, deadlineMisses: 0, rejectedBlocks: 0, workletFaults: 0 }),
    ]

    await Promise.all(runs.map((result) => writeFile(path.join(set, "mac-30-track", `${result.kind}-${result.run}.json`), JSON.stringify(result))))
    await writeFile(path.join(set, "mac-30-track", "discarded-timing-1.json"), "{}")
    // As the old harness wrote it: NaN became null.
    await writeFile(path.join(set, "summary-mac.json"), JSON.stringify({
      measuredAtEpochMs: 1, smoke: false, commit: "c", machine: "m", fixtureSha256: {},
      sets: [{ target: "mac", fixture: "30-track", discarded: [{ file: "discarded-timing-1.json", kind: "timing", run: 0, reason: "warm-up" }], metrics: { deadlineMisses: { spread: null } } }],
    }))

    const [written] = await resummarize(source, path.join(root, "resummary"))
    const summary = summaryFile.parse(JSON.parse(await readFile(path.join(written ?? "", "summary-mac.json"), "utf8")))
    const [first] = summary.sets

    expect(written).toBe(path.join(root, "resummary", "before-1"))
    expect(first?.metrics.openToReadyMs?.values).toEqual([218, 228])
    expect(first?.metrics.openToReadyRepeatMs?.values).toEqual([215, 133, 212, 135])
    expect(first?.metrics.deadlineMisses).toMatchObject({ spread: 0, valid: true })
    expect(first?.discarded).toHaveLength(1)
    expect(await readFile(path.join(set, "summary-mac.json"), "utf8")).toContain("null")
  } finally {
    await rm(root, { recursive: true })
  }
})
