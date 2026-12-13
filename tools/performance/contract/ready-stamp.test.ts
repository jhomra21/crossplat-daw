import { describe, expect, test } from "bun:test"
import { commitsAfterOpen, dashboardCommitStamp, readyStamp, sessionCommitStamps, waitForStamp } from "./ready-stamp"

const stamps = (epochs: number[]) => epochs.map((epochMs) => ({ epochMs, tracks: 0 }))

const commit = (epochMs: number, tracks?: number) => `[benchmark-startup] session-committed epochMs=${epochMs}${tracks === undefined ? "" : ` tracks=${tracks}`}`

describe("sessionCommitStamps", () => {
  test("reads only session-committed stamps, with their track counts, from mixed log output", () => {
    const log = [
      "[benchmark-startup] window-created epochMs=900",
      commit(1000, 0),
      "Native audio host: unrelated line 1041",
      "[benchmark-startup] window-loaded epochMs=1010",
      commit(1200, 31),
    ].join("\n")

    expect(sessionCommitStamps(log)).toEqual([{ epochMs: 1000, tracks: 0 }, { epochMs: 1200, tracks: 31 }])
  })

  test("reports a stamp without a count as having none", () => {
    expect(sessionCommitStamps(commit(1000))).toEqual([{ epochMs: 1000, tracks: undefined }])
  })
})

describe("dashboardCommitStamp", () => {
  test("finds the dashboard's commit after its landing-ready mark", () => {
    expect(dashboardCommitStamp(stamps([700, 850, 1040]), 1000)).toBe(1040)
  })

  test("reports no dashboard commit while none has landed after landing-ready", () => {
    expect(dashboardCommitStamp(stamps([700, 850]), 1000)).toBeUndefined()
  })
})

describe("readyStamp", () => {
  test("chooses the first commit at or after the open mark that holds every track, skipping the dashboard's earlier commit", () => {
    expect(readyStamp([{ epochMs: 700, tracks: 0 }, { epochMs: 1040, tracks: 0 }, { epochMs: 1200, tracks: 31 }, { epochMs: 1300, tracks: 31 }], 1077, 31)).toBe(1200)
  })

  test("skips a partial commit that precedes the full one", () => {
    const opened = [{ epochMs: 1126, tracks: 14 }, { epochMs: 1216, tracks: 31 }]

    expect(readyStamp(opened, 1000, 31)).toBe(1216)
    expect(readyStamp(opened.slice(1), 1000, 31)).toBe(1216)
  })

  test("accepts a full commit at the open mark itself", () => {
    expect(readyStamp([{ epochMs: 1077, tracks: 31 }], 1077, 31)).toBe(1077)
  })

  test("reports no ready commit while every full commit precedes the open mark", () => {
    expect(readyStamp([{ epochMs: 700, tracks: 31 }, { epochMs: 1040, tracks: 31 }], 1077, 31)).toBeUndefined()
  })

  test("does not take a commit with more tracks than the fixture for the full one", () => {
    expect(readyStamp([{ epochMs: 1100, tracks: 33 }], 1000, 31)).toBeUndefined()
  })

  test("refuses a main-process log whose commits carry no track count", () => {
    expect(() => readyStamp([{ epochMs: 1100, tracks: undefined }], 1000, 31)).toThrow("rebuild the packaged app")
  })
})

describe("commitsAfterOpen", () => {
  test("lists the commits from the open mark on, with their counts", () => {
    expect(commitsAfterOpen([{ epochMs: 900, tracks: 0 }, { epochMs: 1126, tracks: 14 }, { epochMs: 1216, tracks: 31 }], 1000)).toEqual([{ epochMs: 1126, tracks: 14 }, { epochMs: 1216, tracks: 31 }])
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
