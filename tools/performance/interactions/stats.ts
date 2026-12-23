// Frame statistics and the before/after rule. Pure functions: no I/O.
import { median } from "../baseline/stats"

// Refresh rates a display reports; a measured rAF rate is snapped to the nearest one, and a rate that is not close to any is a throttled page.
export const knownRefreshRates = [30, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 240]

export const snapRefreshRate = (measuredHz: number) => {
  const nearest = knownRefreshRates.reduce((best, rate) => Math.abs(rate - measuredHz) < Math.abs(best - measuredHz) ? rate : best, knownRefreshRates[0] ?? 60)

  return { hz: nearest, trustworthy: Math.abs(nearest - measuredHz) <= nearest * 0.04 }
}

// rAF spacing is quantised to whole vsyncs, so a frame is over budget once it skipped a vsync: its interval is above 1.5 budgets.
export const overBudgetFactor = 1.5

const sortedQuantile = (sorted: readonly number[], fraction: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0

export const summarizeFrames = (intervalsMs: readonly number[], budgetMs: number) => {
  const sorted = intervalsMs.toSorted((a, b) => a - b)
  const totalMs = intervalsMs.reduce((total, value) => total + value, 0)

  return {
    frames: intervalsMs.length,
    p50Ms: sortedQuantile(sorted, 0.5),
    p95Ms: sortedQuantile(sorted, 0.95),
    p99Ms: sortedQuantile(sorted, 0.99),
    worstMs: sorted.at(-1) ?? 0,
    overBudgetShare: intervalsMs.length === 0 ? 0 : intervalsMs.filter((value) => value > budgetMs * overBudgetFactor).length / intervalsMs.length,
    fps: totalMs === 0 ? 0 : intervalsMs.length / (totalMs / 1000),
  }
}

export const intervalsOf = (times: readonly number[]) => times.slice(1).map((time, index) => time - (times[index] ?? time))

// ---- before/after rule ----

export type Verdict = "worse" | "better" | "same"

export type MetricRule = {
  // Which direction is an improvement.
  readonly better: "lower" | "higher"
  // Whether a worse result fails the comparison; the other metrics are reported only (too noisy or duplicated by a gated one).
  readonly gated: boolean
  // A shift smaller than max(absolute, relative * base median) is never a difference, however quiet the runs were.
  readonly absoluteFloor: number
  readonly relativeFloor: number
}

// Multiple of the larger run-to-run range (max - min over the runs of one side) that the shift of the medians must exceed.
// Calibrated on a build compared with itself, see contract/INTERACTIONS.md.
export const noiseMultiple = 1.5

const range = (values: readonly number[]) => Math.max(...values) - Math.min(...values)

export type Judgement = { verdict: Verdict; shift: number; threshold: number; noise: number }

export const judge = (base: readonly number[], candidate: readonly number[], rule: MetricRule): Judgement => {
  const baseMedian = median(base)
  const shift = median(candidate) - baseMedian
  const worseBy = rule.better === "lower" ? shift : -shift
  const noise = Math.max(range(base), range(candidate))
  const threshold = Math.max(noise * noiseMultiple, rule.absoluteFloor, rule.relativeFloor * Math.abs(baseMedian))

  return { verdict: worseBy > threshold ? "worse" : worseBy < -threshold ? "better" : "same", shift, threshold, noise }
}

export type JudgedRow = { readonly metric: string; readonly verdict: Verdict | "few samples"; readonly gated: boolean }

// FAIL when a gated metric is worse, IMPROVED when none is worse and one is better; invalid runs decide before any metric.
export const overallResult = (rows: readonly JudgedRow[], invalid: readonly string[]) => {
  if (invalid.length > 0) return "INVALID"

  if (rows.some((row) => row.gated && row.verdict === "worse")) return "FAIL"

  return rows.some((row) => row.gated && row.verdict === "better") ? "IMPROVED" : "NO CLEAR DIFFERENCE"
}

// Metric names are "<interaction>.<measure>" or "<group>.<measure>"; the measure decides the rule.
export const ruleFor = (name: string, budgetMs: number): MetricRule => {
  const measure = name.split(".").at(-1) ?? name

  switch (measure) {
    case "p95Ms": return { better: "lower", gated: true, absoluteFloor: budgetMs * 0.25, relativeFloor: 0.05 }
    case "overBudgetShare": return { better: "lower", gated: true, absoluteFloor: 0.03, relativeFloor: 0 }
    case "droppedShare": return { better: "lower", gated: true, absoluteFloor: 0.1, relativeFloor: 0 }
    case "firstPlayheadMs":
    case "firstAudioMs":
    case "worstFrameMs": return { better: "lower", gated: true, absoluteFloor: budgetMs, relativeFloor: 0.1 }
    case "idleMb":
    case "playingMb":
    case "afterRepeatMb":
    case "heapIdleMb":
    case "heapAfterRepeatMb": return { better: "lower", gated: true, absoluteFloor: 20, relativeFloor: 0.05 }
    case "playingPercent": return { better: "lower", gated: true, absoluteFloor: 5, relativeFloor: 0.1 }
    case "fps": return { better: "higher", gated: true, absoluteFloor: 1, relativeFloor: 0.03 }
    case "longTaskMs":
    case "worstMs": return { better: "lower", gated: true, absoluteFloor: budgetMs * 0.25, relativeFloor: 0.05 }
    case "heapGrowthMb":
    case "growthMb": return { better: "lower", gated: false, absoluteFloor: 20, relativeFloor: 0 }
    default: return { better: "lower", gated: false, absoluteFloor: budgetMs * 0.25, relativeFloor: 0.05 }
  }
}
