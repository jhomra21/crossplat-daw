// Interactions that edit the project, for the stress projects: each one proves it happened from the row the app stored (the project's IndexedDB), not from the events sent.
// Trim, selection drag (along and across tracks) and undo/redo run paused; device panels paused; fader and knob while playing.
import { z } from "zod"
import { evaluate, type Cdp } from "../profile/cdp"
import { digestExpression, rowExpression } from "./stored-rows"
import { dragThrough, wheel, type Point } from "./input"
import type { Context, Measured } from "./interactions"
import { laneTop, pixelsPerBar, resetScroll, viewportRect } from "./page-scripts"

const modifierShift = 8
const modifierMeta = 4

const clipRowSchema = z.object({ trackId: z.string(), startSec: z.number(), duration: z.number() })
const rectSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number() })

type Harness = {
  readonly measure: (context: Context, interaction: { readonly name: string; readonly state: "paused" | "playing" }, gesture: {
    readonly prepare?: () => Promise<void>
    readonly gesture: () => Promise<void>
    readonly verify: (outcome: { scroll: { dx: number; dy: number }; elapsedMs: number }) => Promise<void>
    readonly restore?: () => Promise<void>
  }) => Promise<Measured>
  readonly check: (condition: boolean, message: string) => void
}

// Built with the harness's own measure and check, which keeps this file free of an import cycle with interactions.ts.
export const editInteractions = ({ measure, check }: Harness) => {
  const legMs = (context: Context, base: number) => base * context.scale

  const clipRow = async (cdp: Cdp, id: string) => clipRowSchema.parse(await evaluate(cdp, rowExpression("clip", id)))

  // The app writes through a queue, so a row is read until it satisfies the check or the wait ends.
  const rowUntil = async (cdp: Cdp, id: string, accept: (row: z.infer<typeof clipRowSchema>) => boolean) => {
    const startedAt = performance.now()

    for (;;) {
      const row = await clipRow(cdp, id)

      if (accept(row) || performance.now() - startedAt > 6000) return row
      await Bun.sleep(100)
    }
  }

  const digestUntilChanged = async (cdp: Cdp, kind: string, before: number) => {
    const startedAt = performance.now()

    for (;;) {
      const now = z.number().parse(await evaluate(cdp, digestExpression(kind)))

      if (now !== before || performance.now() - startedAt > 6000) return now
      await Bun.sleep(100)
    }
  }

  const key = async (cdp: Cdp, input: { key: string; code: string; code2: number; modifiers: number }) => {
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: input.key, code: input.code, windowsVirtualKeyCode: input.code2, modifiers: input.modifiers })
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: input.key, code: input.code, windowsVirtualKeyCode: input.code2, modifiers: input.modifiers })
    await Bun.sleep(300)
  }

  const undo = (cdp: Cdp) => key(cdp, { key: "z", code: "KeyZ", code2: 90, modifiers: modifierMeta })
  const redo = (cdp: Cdp) => key(cdp, { key: "z", code: "KeyZ", code2: 90, modifiers: modifierMeta | modifierShift })

  const press = async (cdp: Cdp, at: Point, modifiers: number) => {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at, button: "none", buttons: 0, modifiers })
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...at, button: "left", buttons: 1, clickCount: 1, modifiers })
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at, button: "left", clickCount: 1, modifiers })
  }

  const visibleClipsSchema = z.array(z.object({ id: z.string(), lane: z.string().nullable(), x: z.number(), y: z.number() }))

  // Clips whose title bar is on screen (never a drag preview), top to bottom, left to right; `laneIndex` limits it to one lane.
  const visibleClips = (laneIndex?: number) => `(() => {
    const view = document.querySelector('[data-timeline-scroll-viewport="1"]').getBoundingClientRect()
    const lanes = [...document.querySelectorAll('[data-timeline-track-lane]')]
    const scope = ${laneIndex === undefined ? "document" : "lanes[" + laneIndex + "]"}

    return [...scope.querySelectorAll('[data-timeline-clip-id]')].filter((clip) => !clip.getAttribute('data-timeline-clip-id').startsWith('__')).flatMap((clip) => {
      const bar = clip.querySelector('[data-clip-title-bar]')?.getBoundingClientRect()

      const left = bar ? Math.max(bar.left, view.left + 6) : 0
    const right = bar ? Math.min(bar.right, view.right - 6) : 0

    if (!bar || right - left < 60 || bar.top < view.top || bar.bottom > view.bottom) return []

      return [{ id: clip.getAttribute('data-timeline-clip-id'), lane: clip.closest('[data-timeline-track-lane]')?.getAttribute('data-timeline-track-lane') ?? null, x: left + 30, y: bar.top + bar.height / 2 }]
    }).sort((a, b) => a.y - b.y || a.x - b.x)
  })()`

  // Trim: the right edge of a clip that ends on screen, dragged a bar to the left. The stored duration must shrink; undo must bring it back.
  const trim = (context: Context) => {
    const { cdp } = context
    let id = ""
    let edge: Point = { x: 0, y: 0 }
    let barWidth = 0
    let before = 0
    let scrolled = 0

    const find = async () => z.object({ id: z.string(), x: z.number(), y: z.number() }).nullable().parse(await evaluate(cdp, `(() => {
      const view = document.querySelector('[data-timeline-scroll-viewport="1"]').getBoundingClientRect()
      const clip = [...document.querySelectorAll('[data-timeline-clip-id]')].find((element) => {
        const rect = element.getBoundingClientRect()

        return !element.getAttribute('data-timeline-clip-id').startsWith('__') && rect.right < view.right - 12 && rect.right > view.left + ${barWidth * 1.6} && rect.width > ${barWidth * 1.5} && rect.top > view.top && rect.bottom < view.bottom
      })

      if (!clip) return null
      const rect = clip.getBoundingClientRect()

      return { id: clip.getAttribute('data-timeline-clip-id'), x: rect.right - 3, y: rect.top + rect.height / 2 + 10 }
    })()`))

    return measure(context, { name: "trim-paused", state: "paused" }, {
      prepare: async () => {
        await evaluate(cdp, resetScroll)
        await Bun.sleep(150)
        barWidth = z.number().parse(await evaluate(cdp, pixelsPerBar))
        const view = z.object({ left: z.number(), right: z.number(), top: z.number() }).parse(await evaluate(cdp, viewportRect))
        let found = await find()

        // The first screen can hold only long clips; the view is moved a page at a time, as a user would, until a clip ends on it.
        for (let page = 0; found === null && page < 12; page += 1) {
          const delta = ((view.right - view.left) * 0.8) / 40

          await wheel(cdp, { x: view.left + 200, y: view.top + 150 }, { deltaX: delta, deltaY: 0, durationMs: 330 })
          scrolled += delta * 40
          await Bun.sleep(300)
          found = await find()
        }

        check(found !== null, "no clip ends on screen to trim, even after moving the view along")

        if (found === null) return
        id = found.id
        edge = { x: found.x, y: found.y }
        before = (await clipRow(cdp, id)).duration
      },
      gesture: async () => {
        await dragThrough(cdp, edge, [{ x: edge.x - barWidth, y: edge.y }], legMs(context, 800))
      },
      verify: async () => {
        const after = await rowUntil(cdp, id, (row) => row.duration < before - 0.5)

        check(after.duration < before - 0.5, `the stored duration is ${after.duration} s, was ${before} s`)
      },
      restore: async () => {
        await undo(cdp)
        const restored = await rowUntil(cdp, id, (row) => Math.abs(row.duration - before) < 0.01)
        const view = z.object({ left: z.number(), top: z.number() }).parse(await evaluate(cdp, viewportRect))

        await wheel(cdp, { x: view.left + 200, y: view.top + 150 }, { deltaX: -scrolled / 40, deltaY: 0, durationMs: 330 })
        scrolled = 0
        check(Math.abs(restored.duration - before) < 0.01, `undo left the duration at ${restored.duration} s, was ${before} s`)
      },
    })
  }

    type Selection = { readonly ids: readonly string[]; readonly before: ReadonlyMap<string, z.infer<typeof clipRowSchema>>; readonly grab: Point }

  // Selects up to `limit` visible clips (the first by a click, the others with Shift) and stores their rows.
  const select = async (cdp: Cdp, limit: number, laneIndex?: number): Promise<Selection> => {
    const clips = visibleClipsSchema.parse(await evaluate(cdp, visibleClips(laneIndex))).slice(0, limit)
    const [first] = clips

    check(first !== undefined, "no clip is on screen to select")

    if (first === undefined) throw new Error("unreachable")
    await press(cdp, first, 0)

    for (const clip of clips.slice(1)) await press(cdp, clip, modifierShift)
    const before = new Map(await Promise.all(clips.map(async (clip) => [clip.id, await clipRow(cdp, clip.id)] as const)))

    return { ids: clips.map((clip) => clip.id), before, grab: { x: first.x, y: first.y } }
  }

  // Drags a selection by `to`, then proves from the stored rows that every selected clip moved; undo puts them back, redo moves them again, undo restores.
  class Refused extends Error {}

  const selectionDrag = (context: Context, name: string, kind: "along" | "across", limit: number) => {
    const { cdp } = context
    const lanes = context.dragLanes ?? { from: 2, to: 4 }
    let selection: Selection
    let target: Point
    let toLane = ""

    return measure(context, { name, state: "paused" }, {
      prepare: async () => {
        await evaluate(cdp, resetScroll)
        await Bun.sleep(150)
        const barWidth = z.number().parse(await evaluate(cdp, pixelsPerBar))

        selection = await select(cdp, limit, kind === "across" ? lanes.from : undefined)

        if (kind === "along") {
          target = { x: selection.grab.x + barWidth * 1.2, y: selection.grab.y }

          return
        }

        const step = z.number().parse(await evaluate(cdp, `${laneTop(lanes.to)} - ${laneTop(lanes.from)}`))

        toLane = z.string().parse(await evaluate(cdp, `document.querySelectorAll('[data-timeline-track-lane]')[${lanes.to}].getAttribute('data-timeline-track-lane')`))
        target = { x: selection.grab.x, y: selection.grab.y + step }
      },
      gesture: async () => {
        await dragThrough(cdp, selection.grab, [target], legMs(context, 1200))
      },
      verify: async () => {
        await Bun.sleep(500)
        const rows = await Promise.all(selection.ids.map((id) => rowUntil(cdp, id, (row) => kind === "along" ? row.startSec > (selection.before.get(id)?.startSec ?? 0) + 0.5 : row.trackId === toLane)))

        const moved = rows.filter((row, index) => {
          const was = selection.before.get(selection.ids[index] ?? "")

          return kind === "along" ? row.startSec > (was?.startSec ?? 0) + 0.5 : row.trackId === toLane
        }).length

        const sample = rows[0]
        const was = selection.before.get(selection.ids[0] ?? "")

        if (await evaluate(cdp, "document.body.innerText.includes('Move refused')")) {
        await context.shot(`${name}-refused`)
        await evaluate(cdp, "[...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'OK')?.click()")
        throw new Refused(`the app refused to move ${selection.ids.length} selected clips ("Move refused: Recovery payload cannot be captured.")`)
      }

        check(moved === selection.ids.length, `${moved} of ${selection.ids.length} selected clips moved in the stored project (first: start ${was?.startSec} -> ${sample?.startSec} s, track ${was?.trackId} -> ${sample?.trackId})`)
      },
      restore: async () => {
        const unchanged = async () => (await Promise.all(selection.ids.map(async (id) => {
          const was = selection.before.get(id)
          const row = await rowUntil(cdp, id, (current) => current.startSec === was?.startSec && current.trackId === was.trackId)

          return row.startSec === was?.startSec && row.trackId === was.trackId
        }))).every(Boolean)

        await undo(cdp)
        check(await unchanged(), "undo did not put every selected clip back")
        await redo(cdp)
        const redone = await Promise.all(selection.ids.map((id) => rowUntil(cdp, id, (row) => row.startSec !== selection.before.get(id)?.startSec || row.trackId !== selection.before.get(id)?.trackId)))

        check(redone.every((row, index) => row.startSec !== selection.before.get(selection.ids[index] ?? "")?.startSec || row.trackId !== selection.before.get(selection.ids[index] ?? "")?.trackId), "redo did not move the selection again")
        await undo(cdp)
        check(await unchanged(), "the second undo did not put every selected clip back")
      },
    })
  }

  // The app refuses a large selection move in some projects ("Move refused"); the size is halved until a move is accepted, and every refusal is printed, so a limit shows up as a result.
  const selectionDragWithin = async (context: Context, name: string, kind: "along" | "across") => {
    for (let size = selectionSize; ; size = Math.floor(size / 2)) {
      try {
        return await selectionDrag(context, name, kind, size)
      } catch (error) {
        if (!(error instanceof Refused) || size <= 1) throw error
        console.warn(`[finding] ${name}: ${error.message}; trying ${Math.floor(size / 2)}`)
      }
    }
  }

  // Device panels: selecting four tracks one after the other shows each track's own devices.
  const devicePanels = (context: Context) => {
    const { cdp } = context
    const panels = new Set<string>()
    const snapshot = `[...document.querySelectorAll('[title^="Disable "]')].map((element) => element.getAttribute("title")).join("|")`

    return measure(context, { name: "device-panels-paused", state: "paused" }, {
      prepare: async () => {
        await evaluate(cdp, resetScroll)
      },
      gesture: async () => {
        const buttons = z.array(z.object({ x: z.number(), y: z.number() })).parse(await evaluate(cdp, `[...document.querySelectorAll('[aria-label^="Select track "]')].slice(0, 4).map((element) => { const rect = element.getBoundingClientRect(); return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } })`))

        for (const button of buttons) {
          await press(cdp, button, 0)
          await Bun.sleep(400)
          panels.add(z.string().parse(await evaluate(cdp, snapshot)))
        }
      },
      verify: async () => {
        check(panels.size >= 2, `the device panel showed ${panels.size} different device lists for four tracks`)
      },
    })
  }

  // Fader: the first track's volume slider, dragged while playing. The stored track rows must change.
  const fader = (context: Context) => {
    const { cdp } = context
    let slider: z.infer<typeof rectSchema>
    let before = 0
    let text = ""

    return measure(context, { name: "fader-playing", state: "playing" }, {
      prepare: async () => {
        const found = rectSchema.nullable().parse(await evaluate(cdp, `(() => { const element = document.querySelector('input.mixer-volume-slider'); if (!element) return null; const rect = element.getBoundingClientRect(); return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom } })()`))

        check(found !== null, `no volume fader is on screen (${await evaluate(cdp, "document.querySelectorAll('input[type=range]').length")} range inputs)`)

        if (found === null) return
        slider = found
        before = z.number().parse(await evaluate(cdp, digestExpression("track")))
        text = z.string().parse(await evaluate(cdp, "document.querySelector('input.mixer-volume-slider').getAttribute('aria-valuetext')"))
      },
      gesture: async () => {
        const middle = { x: (slider.left + slider.right) / 2, y: (slider.top + slider.bottom) / 2 }

        await dragThrough(cdp, middle, [{ x: middle.x + (slider.right - slider.left) * 0.3, y: middle.y }], legMs(context, 1000))
      },
      verify: async () => {
        const now = await digestUntilChanged(cdp, "track", before)

        check(now !== before, "the stored track rows did not change")
        check(z.string().parse(await evaluate(cdp, "document.querySelector('input.mixer-volume-slider').getAttribute('aria-valuetext')")) !== text, "the fader reading did not change")
      },
      restore: async () => {
        await undo(cdp)
      },
    })
  }

  // Knob: the first enabled knob in the device panel, dragged up while playing. The stored device rows must change.
  const knob = (context: Context) => {
    const { cdp } = context
    let at: Point
    let before = 0
    let value = 0

    return measure(context, { name: "knob-playing", state: "playing" }, {
      prepare: async () => {
        const found = z.object({ x: z.number(), y: z.number() }).nullable().parse(await evaluate(cdp, `(() => { const view = innerHeight; const element = [...document.querySelectorAll('[role="slider"][aria-label]')].find((candidate) => candidate.getAttribute('aria-disabled') !== 'true' && candidate.getBoundingClientRect().top > view * 0.55 && candidate.getBoundingClientRect().bottom < view); if (!element) return null; element.setAttribute('data-ix-knob', ''); const rect = element.getBoundingClientRect(); return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } })()`))

        check(found !== null, "no enabled knob is on screen in the device panel")

        if (found === null) return
        at = found
        before = z.number().parse(await evaluate(cdp, digestExpression("effect")))
        value = z.number().parse(await evaluate(cdp, "Number(document.querySelector('[data-ix-knob]').getAttribute('aria-valuenow'))"))
      },
      gesture: async () => {
        await dragThrough(cdp, at, [{ x: at.x, y: at.y - 60 }], legMs(context, 1000))
      },
      verify: async () => {
        const now = await digestUntilChanged(cdp, "effect", before)

        check(now !== before, "the stored device rows did not change")
        check(z.number().parse(await evaluate(cdp, "Number(document.querySelector('[data-ix-knob]').getAttribute('aria-valuenow'))")) !== value, "the knob reading did not change")
      },
      restore: async () => {
        await undo(cdp)
        await evaluate(cdp, "document.querySelector('[data-ix-knob]')?.removeAttribute('data-ix-knob')")
      },
    })
  }

  const selectionSize = 20


  return {
    paused: async (context: Context): Promise<Measured[]> => [
      await trim(context),
      await selectionDragWithin(context, "drag-selection-along-paused", "along"),
      await selectionDragWithin(context, "drag-selection-across-paused", "across"),
      await devicePanels(context),
    ],
    playing: async (context: Context): Promise<Measured[]> => [await fader(context), await knob(context)],
  }
}
