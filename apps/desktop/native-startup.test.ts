import { expect, test } from "bun:test"
import { gateListener, startNativeServices } from "./native-startup"

const noop = async () => {}

test("a window created right after kickoff does not wait for a 2 s plug-in catalog init, and gated requests wait then succeed", async () => {
  const events: string[] = []
  const startedAt = performance.now()

  const ready = startNativeServices({
    helper: noop,
    recordingSpool: noop,
    controlSocket: async () => { events.push("control-socket") },
    artifacts: noop,
    catalog: async () => {
      await Bun.sleep(2_000)
      events.push("catalog-initialized")
    },
  })

  events.push("window-created")

  const play = gateListener(ready, async (tempo: number) => {
    events.push("play")

    return tempo * 2
  })

  const reply = play(60)
  await Bun.sleep(50)
  expect(events).not.toContain("catalog-initialized")
  expect(events).not.toContain("play")
  expect(await reply).toBe(120)
  expect(events.indexOf("window-created")).toBeLessThan(events.indexOf("catalog-initialized"))
  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(1_900)
  expect(events.slice(-2)).toEqual(["catalog-initialized", "play"])
  expect(events).toContain("control-socket")
})

test("the control socket and recording spool start while the catalog is still scanning", async () => {
  const events: string[] = []
  const catalog = Promise.withResolvers<void>()

  const ready = startNativeServices({
    helper: noop,
    recordingSpool: async () => { events.push("recording-spool") },
    controlSocket: async () => { events.push("control-socket") },
    artifacts: noop,
    catalog: () => catalog.promise,
  })

  await Bun.sleep(10)
  expect(events.toSorted()).toEqual(["control-socket", "recording-spool"])
  catalog.resolve()
  await ready
})

test("gated requests fail with the startup error instead of hanging", async () => {
  const ready = startNativeServices({
    helper: noop,
    recordingSpool: noop,
    controlSocket: noop,
    artifacts: async () => { throw new Error("artifact verification crashed") },
    catalog: noop,
  })

  await expect(gateListener(ready, async () => "unreachable")()).rejects.toThrow("artifact verification crashed")
})
