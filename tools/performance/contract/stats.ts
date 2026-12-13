export const median = (values: readonly number[]) => {
  const sorted = values.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)

  return sorted.length % 2 === 1 ? (sorted[middle] ?? Number.NaN) : ((sorted[middle - 1] ?? Number.NaN) + (sorted[middle] ?? Number.NaN)) / 2
}

export const maximumIqrOfMedian = 0.15

// Linear interpolation between order statistics (R type 7).
const quantile = (sorted: readonly number[], fraction: number) => {
  const position = (sorted.length - 1) * fraction
  const lower = Math.floor(position)
  const low = sorted[lower] ?? Number.NaN
  const high = sorted[Math.ceil(position)] ?? Number.NaN

  return low + (high - low) * (position - lower)
}

// A set is valid only if its interquartile range is <= 15% of its median; otherwise it is re-run on a quieter machine.
// min, max and spread (max - min over the median) stay in the summary as evidence.
// Equal values (all-zero gates included) have no spread and no iqr. A zero median with differing values has no relative
// spread, so the absolute range is reported and the set is invalid. Every returned number is finite: it goes to JSON.
export const summarizeSet = (values: readonly number[]) => {
  if (values.length === 0) return { values: [], median: 0, min: 0, max: 0, spread: 0, iqr: 0, valid: false }
  const sorted = values.toSorted((a, b) => a - b)
  const mid = median(values)
  const min = Math.min(...values)
  const max = Math.max(...values)
  const iqr = quantile(sorted, 0.75) - quantile(sorted, 0.25)
  const spread = mid > 0 ? (max - min) / mid : max - min

  return { values: [...values], median: mid, min, max, spread, iqr, valid: iqr <= mid * maximumIqrOfMedian + Number.EPSILON }
}

export type SetSummary = ReturnType<typeof summarizeSet>

export const agreeWithin = (first: number, second: number, tolerance: number) => (
  Math.abs(first - second) <= tolerance * Math.max(first, second)
)
