import { expect, test } from "bun:test"
import { agreeWithin, median, summarizeSet } from "./stats"

test("median of an odd and an even count", () => {
  expect(median([3, 1, 2])).toBe(2)
  expect(median([4, 1, 3, 2])).toBe(2.5)
})

test("a set is valid only when the interquartile range is at most 15% of the median", () => {
  expect(summarizeSet([100, 110, 115, 105, 100])).toMatchObject({ median: 105, iqr: 10, valid: true })
  expect(summarizeSet([100, 100, 120, 140, 140])).toMatchObject({ median: 120, iqr: 40, valid: false })
  // Exactly 15% of the median still passes.
  expect(summarizeSet([100, 100, 100, 115, 115]).valid).toBe(true)
  expect(summarizeSet([100, 100, 100, 116, 116]).valid).toBe(false)
})

test("a single outlier no longer invalidates a set, but min, max and spread are still reported", () => {
  expect(summarizeSet([100, 100, 105, 110, 130])).toMatchObject({ median: 105, min: 100, max: 130, iqr: 10, valid: true })
  expect(summarizeSet([100, 100, 105, 110, 130]).spread).toBeCloseTo(30 / 105)
})

test("quartiles interpolate linearly, so three values have an iqr of half their range", () => {
  expect(summarizeSet([100, 110, 120]).iqr).toBe(10)
})

test("an empty set is never valid and carries no non-finite number", () => {
  const set = summarizeSet([])

  expect(set.valid).toBe(false)
  expect([set.median, set.min, set.max, set.spread, set.iqr].every(Number.isFinite)).toBe(true)
})

test("a set whose values are all equal, zeros included, has no spread, no iqr and stays valid", () => {
  expect(summarizeSet([0, 0, 0])).toMatchObject({ median: 0, spread: 0, iqr: 0, valid: true })
  expect(summarizeSet([7, 7, 7])).toMatchObject({ spread: 0, iqr: 0, valid: true })
})

test("a zero median with differing values reports its absolute range and is invalid", () => {
  const set = summarizeSet([0, 0, 0, 4, 4])

  expect(set).toMatchObject({ median: 0, spread: 4, valid: false })
  expect([set.median, set.min, set.max, set.spread, set.iqr].every(Number.isFinite)).toBe(true)
})

test("every number of a summarised set survives JSON", () => {
  for (const values of [[], [0, 0, 0], [0, 0, 5], [1, 2, 3]]) {
    const set = summarizeSet(values)

    expect(JSON.parse(JSON.stringify(set))).toEqual(set)
  }
})

test("two set medians agree when they differ by at most 10% of the larger", () => {
  expect(agreeWithin(100, 109, 0.1)).toBe(true)
  expect(agreeWithin(100, 120, 0.1)).toBe(false)
})
