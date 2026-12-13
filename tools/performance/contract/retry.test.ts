import { expect, test } from "bun:test"
import { measureWithRetries, type DiscardEvidence } from "./retry"
import { StepTimeout } from "./timeout"
import type { RunResult } from "./spec"

const result = (foreignCpuPercent: number): RunResult => ({ target: "mac", fixture: "30-track", kind: "window", run: 1, metrics: {}, loadAverage1m: 0, foreignCpuPercent, opens: [], detail: undefined })

const recordDiscards = () => {
  const discards: { reason: string; evidence: DiscardEvidence }[] = []

  return { discards, onDiscard: async (reason: string, evidence: DiscardEvidence) => { discards.push({ reason, evidence }) } }
}

test("a run that times out is discarded with the step and measured again", async () => {
  const { discards, onDiscard } = recordDiscards()
  let attempts = 0

  const kept = await measureWithRetries({
    measure: async () => {
      attempts += 1

      if (attempts === 1) throw new StepTimeout("footprint sample 3/6 timed out after 20000 ms")

      return result(5)
    },
    onDiscard,
  })

  expect(kept.foreignCpuPercent).toBe(5)
  expect(attempts).toBe(2)
  expect(discards).toEqual([{ reason: "footprint sample 3/6 timed out after 20000 ms", evidence: { timedOut: "footprint sample 3/6 timed out after 20000 ms" } }])
})

test("a run that keeps timing out fails after the retries are used", async () => {
  const { discards, onDiscard } = recordDiscards()
  const error = await measureWithRetries({ measure: async () => { throw new StepTimeout("ps timed out after 15000 ms") }, onDiscard }).catch((caught) => caught)

  expect(error.message).toBe("ps timed out after 15000 ms (3 attempts)")
  expect(discards).toHaveLength(2)
})

test("a foreign-CPU run is discarded with its result and repeated", async () => {
  const { discards, onDiscard } = recordDiscards()
  const results = [result(250), result(10)]

  const kept = await measureWithRetries({ measure: async () => results.shift() ?? result(0), onDiscard })

  expect(kept.foreignCpuPercent).toBe(10)
  expect(discards).toEqual([{ reason: "foreign CPU 250% is above 100%", evidence: result(250) }])
})

test("an error that is not a timeout stops the recording", async () => {
  const { onDiscard } = recordDiscards()

  expect(measureWithRetries({ measure: async () => { throw new Error("The transport stopped playing during the window.") }, onDiscard })).rejects.toThrow("The transport stopped playing")
})
