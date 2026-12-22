import { z } from "zod"

// One run (one fresh browser process). metrics is flat: "<interaction>.<measure>" or "<group>.<measure>", every value finite.
export const resultSchema = z.object({
  kind: z.enum(["frames", "trace", "memory"]),
  platform: z.string(),
  memoryKind: z.string(),
  dist: z.string(),
  hz: z.number(),
  budgetMs: z.number(),
  loadAverage1m: z.number(),
  // CPU of every process outside the browser and harness trees over the run, percent of one core; a noisy neighbour shows here.
  foreignCpuPercent: z.number(),
  metrics: z.record(z.string(), z.number().finite()),
  detail: z.unknown(),
})

export type RunResult = z.infer<typeof resultSchema>

// Above this much other work on the machine a run is thrown away and repeated (same limit as the contract harness).
export const foreignCpuLimitPercent = 100
