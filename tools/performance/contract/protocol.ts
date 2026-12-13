import { median } from "./stats"

// CPU of every process outside the launched app or browser tree, in percent of one core, over one run. Above this a run is
// discarded and repeated: something else was using more than a core, so the numbers would not describe the product.
export const foreignCpuLimitPercent = 100
export const maximumRetries = 2

export const shouldRetry = (foreignCpuPercent: number, retriesUsed: number) => foreignCpuPercent > foreignCpuLimitPercent && retriesUsed < maximumRetries

// The launch order of a recording: set 0, set 1, set 0, set 1, ... so a drifting machine hits both sets alike.
export const interleave = (sets: number, runs: number) => Array.from({ length: sets * runs }, (_, index) => ({ set: index % sets, run: Math.floor(index / sets) + 1 }))

export type Open = { openIndex: number; openToReadyMs: number }

// First opens of a launch can differ systematically from later ones, so the summary shows each position's median.
export const medianByOpenIndex = (opens: readonly Open[]) => {
  const byIndex = Map.groupBy(opens, (open) => open.openIndex)

  return Array.from({ length: Math.max(-1, ...byIndex.keys()) + 1 }, (_, index) => median((byIndex.get(index) ?? []).map((open) => open.openToReadyMs)))
}
