// Trusted input over CDP (Input.dispatchMouseEvent), paced like a real pointing device.
import type { Cdp } from "../profile/cdp"

export type Point = { readonly x: number; readonly y: number }

// A high-polling mouse or a 120 Hz trackpad reports at about the display rate; the pointer events reach the page as often as that.
export const pointerRateHz = 120

const modifierControl = 2

const mouse = async (cdp: Cdp, params: { type: string; x: number; y: number; button?: string; buttons?: number; clickCount?: number; deltaX?: number; deltaY?: number; modifiers?: number }) => {
  await cdp.send("Input.dispatchMouseEvent", { button: "none", buttons: 0, ...params })
}

// Starts step(i) at i / hz seconds from now, sleeping to the due time, and resolves once every step has finished. The steps are not awaited
// one by one: a device does not wait for the page, and CDP only answers an input event once the page has handled it, so waiting
// would let a slow page slow its own input down and hide the slowdown.
export const paced = async (count: number, hz: number, step: (index: number) => Promise<void>) => {
  const startedAt = performance.now()
  const pending: Promise<void>[] = []

  for (let index = 0; index < count; index += 1) {
    const wait = startedAt + index * 1000 / hz - performance.now()

    if (wait > 1) await Bun.sleep(wait)
    pending.push(step(index))
  }

  await Promise.all(pending)
}

export const click = async (cdp: Cdp, at: Point) => {
  await mouse(cdp, { type: "mouseMoved", ...at })
  await mouse(cdp, { type: "mousePressed", ...at, button: "left", buttons: 1, clickCount: 1 })
  await mouse(cdp, { type: "mouseReleased", ...at, button: "left", clickCount: 1 })
}

// Press at from, move to each waypoint in order (linear, at the pointer rate) taking durationMs per leg, release at the last point.
// onPress and onLeg run between events, so a caller can read page state mid-gesture (each read is a few milliseconds).
export const dragThrough = async (cdp: Cdp, from: Point, waypoints: readonly Point[], legMs: number, hooks: { onPress?: () => Promise<void>; onLeg?: (index: number) => Promise<void> } = {}) => {
  await mouse(cdp, { type: "mouseMoved", ...from })
  await mouse(cdp, { type: "mousePressed", ...from, button: "left", buttons: 1, clickCount: 1 })
  await hooks.onPress?.()
  const steps = Math.round(legMs / 1000 * pointerRateHz)
  let start = from

  for (const [legIndex, target] of waypoints.entries()) {
    const legStart = start

    await paced(steps, pointerRateHz, (index) => {
      const fraction = (index + 1) / steps

      return mouse(cdp, { type: "mouseMoved", x: legStart.x + (target.x - legStart.x) * fraction, y: legStart.y + (target.y - legStart.y) * fraction, button: "left", buttons: 1 })
    })
    start = target
    await hooks.onLeg?.(legIndex)
  }

  await mouse(cdp, { type: "mouseReleased", ...start, button: "left", clickCount: 1 })
}

// Wheel events at the pointer rate: delta per event, optionally with Control held (the timeline zooms on Ctrl+wheel).
export const wheel = async (cdp: Cdp, at: Point, input: { deltaX: number; deltaY: number; durationMs: number; zoom?: boolean }) => {
  await mouse(cdp, { type: "mouseMoved", ...at })
  await paced(Math.round(input.durationMs / 1000 * pointerRateHz), pointerRateHz, () => mouse(cdp, { type: "mouseWheel", ...at, deltaX: input.deltaX, deltaY: input.deltaY, modifiers: input.zoom ? modifierControl : 0 }))
}
