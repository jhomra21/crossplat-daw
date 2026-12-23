// Native audio host counters through the control CLI (`host diagnostics-v2`) of an app started with a private profile.
import path from "node:path"
import { z } from "zod"
import { runCommand } from "./timeout"
import { root } from "./spec"

const cli = path.join(root, "packages/control-cli/dist/daw-control.js")

const count = z.string().regex(/^\d+$/).transform(Number)

const diagnosticsSchema = z.object({
  data: z.object({
    audio: z.object({ workletFaultCount: z.number() }),
    native: z.object({
      status: z.string(),
      diagnostics: z.object({
        rejectedBlocks: z.number(),
        realtimePerformance: z.object({ deadlineMisses: count, processingP50Nanoseconds: count, processingMaximumNanoseconds: count, observationCount: count }).optional(),
      }).optional(),
    }),
  }),
})

export const readDiagnostics = async (profile: string) => {
  const { text, exitCode } = await runCommand("control CLI host diagnostics", ["bun", cli, "host", "diagnostics-v2"], { timeoutMs: 30_000, env: { ...process.env, DAW_DESKTOP_USER_DATA: profile, DAW_CONTROL_AUTH_PATH: path.join(profile, "control-auth.json") } })

  if (exitCode !== 0) throw new Error(`The control CLI host diagnostics exited with ${exitCode}.`)
  const parsed = diagnosticsSchema.parse(JSON.parse(text))
  const native = parsed.data.native.diagnostics

  if (!native?.realtimePerformance) throw new Error(`Native realtime diagnostics are unavailable (status ${parsed.data.native.status}).`)

  return {
    deadlineMisses: native.realtimePerformance.deadlineMisses,
    rejectedBlocks: native.rejectedBlocks,
    workletFaults: parsed.data.audio.workletFaultCount,
    callbackP50Ns: native.realtimePerformance.processingP50Nanoseconds,
    callbackMaxNs: native.realtimePerformance.processingMaximumNanoseconds,
    observations: native.realtimePerformance.observationCount,
  }
}

// The page can finish loading while the native host is still starting after the project switch, and the CLI then reports it failed.
export const readDiagnosticsOnceUp = async (profile: string) => {
  const startedAt = performance.now()

  for (;;) {
    try {
      return await readDiagnostics(profile)
    } catch (error) {
      if (performance.now() - startedAt > 30_000) throw error
      await Bun.sleep(100)
    }
  }
}
