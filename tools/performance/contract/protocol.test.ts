import { describe, expect, test } from "bun:test"
import { foreignCpuLimitPercent, interleave, medianByOpenIndex, shouldRetry } from "./protocol"

describe("shouldRetry", () => {
  test("keeps a run at or under the foreign CPU limit", () => {
    expect(foreignCpuLimitPercent).toBe(100)
    expect(shouldRetry(100, 0)).toBe(false)
    expect(shouldRetry(100.1, 0)).toBe(true)
  })

  test("repeats a noisy run at most twice", () => {
    expect(shouldRetry(250, 1)).toBe(true)
    expect(shouldRetry(250, 2)).toBe(false)
  })
})

describe("interleave", () => {
  test("alternates the sets for every run", () => {
    expect(interleave(2, 2)).toEqual([{ set: 0, run: 1 }, { set: 1, run: 1 }, { set: 0, run: 2 }, { set: 1, run: 2 }])
  })

  test("one set is a plain sequence", () => {
    expect(interleave(1, 2)).toEqual([{ set: 0, run: 1 }, { set: 0, run: 2 }])
  })
})

test("medianByOpenIndex reports the median of each open position separately", () => {
  const opens = [
    { openIndex: 0, openToReadyMs: 300 }, { openIndex: 1, openToReadyMs: 200 }, { openIndex: 2, openToReadyMs: 210 },
    { openIndex: 0, openToReadyMs: 320 }, { openIndex: 1, openToReadyMs: 190 }, { openIndex: 2, openToReadyMs: 200 },
  ]

  expect(medianByOpenIndex(opens)).toEqual([310, 195, 205])
})
