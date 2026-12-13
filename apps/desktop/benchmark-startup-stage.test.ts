import { expect, test } from "bun:test"
import { benchmarkStartupStage, benchmarkLoadFailure } from "./benchmark-startup-stage"

test("only emits bounded startup labels for disposable benchmark app", () => {
  const received: string[] = []
  benchmarkStartupStage("1", "before-native-helper", (line) => received.push(line))
  benchmarkStartupStage(undefined, "window-created", (line) => received.push(line))
  expect(received).toEqual(["[benchmark-startup] before-native-helper"])
})

test("stamps the committed-session stage with wall-clock time when asked", () => {
  const received: string[] = []
  benchmarkStartupStage("1", "session-committed", (line) => received.push(line), 1_700_000_000_123)
  benchmarkStartupStage(undefined, "session-committed", (line) => received.push(line), 1)
  expect(received).toEqual(["[benchmark-startup] session-committed epochMs=1700000000123"])
})

test("appends the committed session's track count to the commit stamp", () => {
  const received: string[] = []
  benchmarkStartupStage("1", "session-committed", (line) => received.push(line), 1_700_000_000_123, () => ({ tracks: 31 }))
  expect(received).toEqual(["[benchmark-startup] session-committed epochMs=1700000000123 tracks=31"])
})

test("reads the committed session only when the trace is enabled", () => {
  let reads = 0
  benchmarkStartupStage(undefined, "session-committed", () => undefined, 1, () => {
    reads++

    return { tracks: 31 }
  })
  expect(reads).toBe(0)
})

test("reports only bounded navigation failure code without URL disclosure", () => {
  const received: string[] = []
  benchmarkLoadFailure("1", -6, "private://secret", (line) => received.push(line))
  expect(received).toEqual(["[benchmark-startup] load-failed code=-6"])
})
