import { foreignCpuLimitPercent, maximumRetries, shouldRetry } from "./protocol"
import type { RunResult } from "./spec"
import { StepTimeout } from "./timeout"

export type DiscardEvidence = RunResult | { timedOut: string }

// Measures one launch until one counts. A launch whose foreign CPU is over the limit, or one that timed out in a step, is handed to
// onDiscard (with its result, or the step that timed out) and repeated; a launch that times out on every attempt fails the recording.
export const measureWithRetries = async (input: { measure: () => Promise<RunResult>; onDiscard: (reason: string, evidence: DiscardEvidence) => Promise<void> }) => {
  for (let retries = 0; ; retries += 1) {
    const outcome = await input.measure().catch((error) => {
      if (!(error instanceof StepTimeout)) throw error

      return error
    })

    if (outcome instanceof StepTimeout) {
      if (retries >= maximumRetries) throw new Error(`${outcome.message} (${retries + 1} attempts)`)
      await input.onDiscard(outcome.message, { timedOut: outcome.message })
      continue
    }

    if (!shouldRetry(outcome.foreignCpuPercent, retries)) return outcome
    await input.onDiscard(`foreign CPU ${outcome.foreignCpuPercent.toFixed(0)}% is above ${foreignCpuLimitPercent}%`, outcome)
  }
}
