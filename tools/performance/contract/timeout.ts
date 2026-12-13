// Bounds for every wait the harness cannot see into. A step that exceeds its bound throws StepTimeout naming the step, and the run
// that held it is discarded and repeated instead of hanging the recording.
export class StepTimeout extends Error {}

// One timer per call, cleared as soon as the work settles; the race is the only way to stop waiting on a promise that never settles.
export const withTimeout = async <T>(step: string, timeoutMs: number, work: Promise<T>): Promise<T> => {
  const expired = Promise.withResolvers<never>()
  const timer = setTimeout(() => expired.reject(new StepTimeout(`${step} timed out after ${timeoutMs} ms`)), timeoutMs)

  try {
    return await Promise.race([work, expired.promise])
  } finally {
    clearTimeout(timer)
  }
}

// Runs a command and kills it at the bound. The exit code is the caller's to judge.
export const runCommand = async (step: string, command: readonly string[], input: { timeoutMs: number; env?: Record<string, string | undefined> }) => {
  const child = Bun.spawn([...command], { env: input.env, stdout: "pipe", stderr: "ignore", timeout: input.timeoutMs, killSignal: "SIGKILL" })
  const text = await new Response(child.stdout).text()
  const exitCode = await child.exited

  if (child.signalCode === "SIGKILL") throw new StepTimeout(`${step} timed out after ${input.timeoutMs} ms`)

  return { text, exitCode }
}
