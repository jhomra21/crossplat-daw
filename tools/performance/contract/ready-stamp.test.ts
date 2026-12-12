import { describe, expect, test } from "bun:test"
import { dashboardCommitStamp, readyStamp, sessionCommitStamps, waitForStamp } from "./ready-stamp"

const commit = (epochMs: number) => `[benchmark-startup] session-committed epochMs=${epochMs}`

describe("sessionCommitStamps", () => {
  test("reads only session-committed stamps from mixed log output", () => {
    const log = [
      "[benchmark-startup] window-created epochMs=900",
      commit(1000),
      "Native audio host: unrelated line 1041",
      "[benchmark-startup] window-loaded epochMs=1010",
      commit(1200),
    ].join("\n")

    expect(sessionCommitStamps(log)).toEqual([1000, 1200])
  })
})

describe("dashboardCommitStamp", () => {
  test("finds the dashboard's commit after its landing-ready mark", () => {
    expect(dashboardCommitStamp([700, 850, 1040], 1000)).toBe(1040)
  })

  test("reports no dashboard commit while none has landed after landing-ready", () => {
    expect(dashboardCommitStamp([700, 850], 1000)).toBeUndefined()
  })
})

describe("readyStamp", () => {
  test("chooses the first commit at or after the open mark, skipping the dashboard's earlier commit", () => {
    expect(readyStamp([700, 1040, 1200, 1300], 1077)).toBe(1200)
  })

  test("accepts a commit at the open mark itself", () => {
    expect(readyStamp([1077], 1077)).toBe(1077)
  })

  test("reports no ready commit when every stamp precedes the open mark", () => {
    expect(readyStamp([700, 1040], 1077)).toBeUndefined()
  })
})

describe("waitForStamp", () => {
  test("returns the first value the finder yields", async () => {
    let calls = 0

    const find = () => {
      calls += 1

      return calls < 3 ? undefined : 42
    }

    expect(await waitForStamp(find, { timeoutMs: 1000, message: "never" })).toBe(42)
  })

  test("times out with the given message when no stamp appears", async () => {
    await expect(waitForStamp(() => undefined, { timeoutMs: 30, message: "no dashboard commit" })).rejects.toThrow("no dashboard commit")
  })
})
