import { expect, test } from "bun:test"
import { runCommand, StepTimeout, withTimeout } from "./timeout"

test("withTimeout passes a result through", async () => {
  expect(await withTimeout("quick step", 1000, Promise.resolve(7))).toBe(7)
})

test("withTimeout names the step that never settled", async () => {
  const error = await withTimeout("never step", 20, new Promise<number>(() => undefined)).catch((caught) => caught)

  expect(error).toBeInstanceOf(StepTimeout)
  expect(error.message).toBe("never step timed out after 20 ms")
})

test("withTimeout keeps a failure of the work as it is", async () => {
  const error = await withTimeout("failing step", 1000, Promise.reject(new Error("boom"))).catch((caught) => caught)

  expect(error).not.toBeInstanceOf(StepTimeout)
  expect(error.message).toBe("boom")
})

test("runCommand returns output and exit code", async () => {
  expect(await runCommand("echo", ["echo", "hello"], { timeoutMs: 5000 })).toEqual({ text: "hello\n", exitCode: 0 })
  expect((await runCommand("false", ["false"], { timeoutMs: 5000 })).exitCode).toBe(1)
})

test("runCommand kills a command that outlives its bound and names the step", async () => {
  const startedAt = performance.now()
  const error = await runCommand("sleeping command", ["sleep", "30"], { timeoutMs: 100 }).catch((caught) => caught)

  expect(error).toBeInstanceOf(StepTimeout)
  expect(error.message).toBe("sleeping command timed out after 100 ms")
  expect(performance.now() - startedAt).toBeLessThan(5000)
})
