import { expect, test } from "bun:test"
import { createPlaybackDeviceTap } from "./portable-playback-device-tap"
import { createPlaybackState } from "./portable-playback-state"
import { createContextSuspendWatch } from "./portable-playback-context-state"

const fakeContext = () => {
  const target = new EventTarget()
  const context = Object.assign(target, { state: "running" })

  return { context, setState: (state: string) => { context.state = state; target.dispatchEvent(new Event("statechange")) } }
}

const setup = () => {
  const calls: string[] = []

  const watch = createContextSuspendWatch({
    deviceTap: { reset: () => calls.push("deviceTap") },
    meters: { reset: () => calls.push("meters") },
    spectrum: { reset: () => calls.push("spectrum") },
  })

  return { calls, watch }
}

test("a context that stops running resets the device tap, the meters and the spectrum", () => {
  const { calls, watch } = setup()
  const { context, setState } = fakeContext()
  watch(context)
  setState("suspended")
  expect(calls).toEqual(["deviceTap", "meters", "spectrum"])
})

test("closed and interrupted count as not running", () => {
  const { calls, watch } = setup()
  const { context, setState } = fakeContext()
  watch(context)
  setState("interrupted")
  setState("closed")
  expect(calls.length).toBe(6)
})

test("a context that is running resets nothing, including the resume", () => {
  const { calls, watch } = setup()
  const { context, setState } = fakeContext()
  watch(context)
  setState("running")
  expect(calls).toEqual([])
})

test("a replaced or detached context no longer resets anything", () => {
  const { calls, watch } = setup()
  const first = fakeContext()
  const second = fakeContext()
  watch(first.context)
  watch(second.context)
  first.setState("suspended")
  expect(calls).toEqual([])
  watch(undefined)
  second.setState("suspended")
  expect(calls).toEqual([])
})

test("the device tap hears null for every subscribed track when the context suspends", () => {
  const tap = createPlaybackDeviceTap(createPlaybackState())
  const heard: Array<unknown> = []
  tap.subscribeChain("track-a", (levels) => heard.push(levels))
  tap.reset()
  expect(heard).toEqual([null])
})
