// The interactions the check drives, each with a proof that it really happened. A gesture that did nothing throws, so a run
// that never scrolled or never moved a clip fails instead of reporting an empty, fast result.
import { z } from "zod"
import { evaluate, traceEnd, traceStart, type Cdp } from "../profile/cdp"
import { click, dragThrough, wheel, type Point } from "./input"
import { buttonCenter, clipById, clipInLane, laneTop, pixelsPerBar, readPlayhead, resetScroll, rulerRect, viewportRect, visibleStartBar } from "./page-scripts"
import { intervalsOf, summarizeFrames } from "./stats"
import { summarizeTraceFrames, traceCategories } from "./trace-frames"

const rectSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number() })
const clipSchema = z.object({ id: z.string(), lane: z.string().nullable(), label: z.string(), titleY: z.number(), left: z.number(), right: z.number(), top: z.number(), bottom: z.number(), width: z.number() })

const recorderSchema = z.object({
  times: z.array(z.number()),
  longTasks: z.array(z.number()),
  inputDelays: z.array(z.object({ name: z.string(), duration: z.number() })),
  loaf: z.array(z.object({ duration: z.number(), blocking: z.number(), scripts: z.array(z.string()) })),
  scroll: z.object({ dx: z.number(), dy: z.number() }),
  visibility: z.string(),
})

const playSchema = z.object({ firstPlayheadMs: z.number().nullable(), firstAudioMs: z.number().nullable(), worstFrameMs: z.number(), frames: z.number(), outputLatencyMs: z.number() })

export type Context = {
  readonly cdp: Cdp
  readonly budgetMs: number
  // Multiplies every gesture's duration; a pilot runs shorter gestures.
  readonly scale: number
  // Collect compositor frame reports (a trace) instead of the in-page frame recorder's figures.
  readonly trace: boolean
  readonly shot: (name: string) => Promise<void>
  // Run only the interactions whose name contains this text (plus play-press, which starts playback for the playing ones).
  readonly only?: string
  // In a project shorter than a few screens Follow pages past the dragged clip during playback, so each drag starts from the beginning.
  readonly rewindPlayingDrags?: boolean
  // Deep profiling: brackets the gesture of each interaction (profiler, trace, counters). Never set in the before/after check.
  readonly observe?: { readonly start: (name: string) => Promise<void>; readonly stop: (name: string) => Promise<void> }
}

const only = Bun.env.PERF_ONLY

export type Interaction = { readonly name: string; readonly state: "paused" | "playing" }

export type Measured = {
  readonly name: string
  readonly state: Interaction["state"]
  readonly intervalsMs: readonly number[]
  readonly longTasks: readonly number[]
  readonly slowInputs: readonly { name: string; duration: number }[]
  readonly loaf: z.infer<typeof recorderSchema>["loaf"]
  readonly trace?: ReturnType<typeof summarizeTraceFrames>
  readonly play?: z.infer<typeof playSchema>
}

const check = (condition: boolean, message: string) => {
  if (!condition) throw new Error(`Interaction did not happen: ${message}`)
}

const rectOf = async (cdp: Cdp, expression: string) => rectSchema.parse(await evaluate(cdp, expression))
const clipOf = async (cdp: Cdp, expression: string) => clipSchema.parse(await evaluate(cdp, expression))
const playhead = async (cdp: Cdp) => z.number().parse(await evaluate(cdp, readPlayhead))
const pointInViewport = (viewport: z.infer<typeof rectSchema>, xFraction: number, yFraction: number): Point => ({ x: viewport.left + (viewport.right - viewport.left) * xFraction, y: viewport.top + (viewport.bottom - viewport.top) * yFraction })

export const pause = async (cdp: Cdp) => {
  if (await evaluate(cdp, "document.querySelector(\"button[aria-label='Pause']\")!==null")) await click(cdp, z.object({ x: z.number(), y: z.number() }).parse(await evaluate(cdp, buttonCenter("Pause"))))
  const startedAt = performance.now()

  while (!(await evaluate(cdp, "document.querySelector(\"button[aria-label='Play']\")!==null"))) {
    if (performance.now() - startedAt > 10_000) throw new Error("Pause never took effect.")
    await Bun.sleep(50)
  }
}

// Home locates the playhead at the start; with Follow on the view comes with it. Unlike a click on the ruler it does not depend on where the view is.
export const seekToStart = async (cdp: Cdp) => {
  await evaluate(cdp, "document.activeElement?.blur?.()")
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Home", code: "Home", windowsVirtualKeyCode: 36 })
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Home", code: "Home", windowsVirtualKeyCode: 36 })
  await Bun.sleep(400)
  await evaluate(cdp, resetScroll)
  await Bun.sleep(200)
  check(await playhead(cdp) < 2, "the playhead did not return to the start")
}

type Gesture = {
  readonly prepare?: () => Promise<void>
  // Runs inside the measured window.
  readonly gesture: () => Promise<void>
  readonly verify: (outcome: { scroll: { dx: number; dy: number }; elapsedMs: number }) => Promise<void>
  // Revert the state outside the window (put a dragged clip back).
  readonly restore?: () => Promise<void>
}

// One measured window: settle, prepare, record, gesture, let the last frames land, stop, verify, restore.
const measure = async (context: Context, interaction: Interaction, gesture: Gesture): Promise<Measured> => {
  const { cdp } = context

  await Bun.sleep(500)

  // The same view for every paused gesture: earlier zooms and scrolls would otherwise leave it somewhere else each pass.
  if (interaction.state === "paused") await seekToStart(cdp)
  await gesture.prepare?.()
  const events = context.trace ? await traceStart(cdp, traceCategories) : []

  await context.observe?.start(interaction.name)
  await evaluate(cdp, "window.__ix.start()")
  const startedAt = performance.now()
  await gesture.gesture()

  await Bun.sleep(300)
  const recorded = recorderSchema.parse(await evaluate(cdp, "window.__ix.stop()"))
  const elapsedMs = performance.now() - startedAt

  await context.observe?.stop(interaction.name)

  if (context.trace) await traceEnd(cdp)
  check(recorded.visibility === "visible", `the page was ${recorded.visibility}`)
  check(recorded.times.length > 5, "no frames were recorded")
  await gesture.verify({ scroll: recorded.scroll, elapsedMs })
  await context.shot(interaction.name)
  await gesture.restore?.()

  return {
    name: interaction.name,
    state: interaction.state,
    intervalsMs: intervalsOf(recorded.times),
    longTasks: recorded.longTasks,
    slowInputs: recorded.inputDelays,
    loaf: recorded.loaf,
    trace: context.trace ? summarizeTraceFrames(events) : undefined,
  }
}

const legMs = (context: Context, base: number) => base * context.scale

const scrub = (context: Context, state: Interaction["state"]) => measure(context, { name: `scrub-${state}`, state }, (() => {
  const { cdp } = context
  const reads: number[] = []

  return {
    gesture: async () => {
      const ruler = await rectOf(cdp, rulerRect)
      const viewport = await rectOf(cdp, viewportRect)
      const y = ruler.top + (ruler.bottom - ruler.top) * 0.75
      const at = (fraction: number) => ({ x: viewport.left + (viewport.right - viewport.left) * fraction, y })
      const read = async () => { reads.push(await playhead(cdp)) }

      await dragThrough(cdp, at(0.2), [at(0.8), at(0.4)], legMs(context, 1200), { onPress: read, onLeg: read })
    },
    verify: async () => {
      const [pressed, far] = reads

      check(pressed !== undefined && far !== undefined && far - pressed > 0.5, `the playhead did not follow the pointer (${reads.join(", ")})`)
    },
  }
})())

const zoom = (context: Context, state: Interaction["state"]) => measure(context, { name: `zoom-${state}`, state }, (() => {
  const { cdp } = context
  const widths: number[] = []

  // The timeline commits the settled zoom after a short idle; the ruler spacing shows the committed scale.
  const readWidth = async () => {
    await Bun.sleep(600)
    widths.push(z.number().parse(await evaluate(cdp, pixelsPerBar)))
  }

  return {
    prepare: async () => {
      await evaluate(cdp, resetScroll)
      await Bun.sleep(100)
      widths.length = 0
      widths.push(z.number().parse(await evaluate(cdp, pixelsPerBar)))
    },
    gesture: async () => {
      const at = pointInViewport(await rectOf(cdp, viewportRect), 0.5, 0.5)

      await wheel(cdp, at, { deltaX: 0, deltaY: -5, durationMs: legMs(context, 1500), zoom: true })
      await readWidth()
      await wheel(cdp, at, { deltaX: 0, deltaY: 5, durationMs: legMs(context, 1500), zoom: true })
      await readWidth()
    },
    verify: async () => {
      const [start, zoomedIn, zoomedOut] = widths

      check(start !== undefined && zoomedIn !== undefined && zoomedOut !== undefined && zoomedIn > start * 1.5 && zoomedOut < zoomedIn * 0.67, `the pixels per bar went ${widths.map((width) => width.toFixed(0)).join(" -> ")}`)
    },
  }
})())

const scrollGesture = (context: Context, state: Interaction["state"], axis: "horizontal" | "vertical") => {
  const { cdp } = context
  const horizontal = axis === "horizontal"
  const delta = horizontal ? { deltaX: 40, deltaY: 0 } : { deltaX: 0, deltaY: 30 }
  let startBar = 0

  return measure(context, { name: `scroll-${horizontal ? "h" : "v"}-${state}`, state }, {
    prepare: async () => {
      await evaluate(cdp, resetScroll)
      await Bun.sleep(150)
      startBar = z.number().parse(await evaluate(cdp, visibleStartBar))
    },
    gesture: async () => {
      await wheel(cdp, pointInViewport(await rectOf(cdp, viewportRect), 0.5, 0.5), { ...delta, durationMs: legMs(context, 2000) })
    },
    verify: async ({ scroll }) => {
      // Horizontal movement shows as time moving under a fixed scrollLeft, vertical as scrollTop.
      const moved = horizontal ? Math.abs(z.number().parse(await evaluate(cdp, visibleStartBar)) - startBar) : scroll.dy

      check(moved > (horizontal ? 1 : 50), `the view moved ${moved.toFixed(2)} (${horizontal ? "bars" : "px"})`)
    },
    restore: async () => {
      if (horizontal) await wheel(cdp, pointInViewport(await rectOf(cdp, viewportRect), 0.5, 0.5), { deltaX: -delta.deltaX, deltaY: 0, durationMs: legMs(context, 2000) })
      await evaluate(cdp, resetScroll)
    },
  })
}

// A clip rectangle is cut to the viewport, so its left edge does not show where the clip starts; its label ("..., bar 3") does.
const barOf = (clip: z.infer<typeof clipSchema>) => Number(/bar (\d+)/.exec(clip.label)?.[1])

const drag = (context: Context, state: Interaction["state"], kind: "along" | "across") => {
  const { cdp } = context
  let before: z.infer<typeof clipSchema>
  let from: Point
  let to: Point
  let barWidth = 0
  let midTop = Number.NaN
  let moved = false

  return measure(context, { name: `drag-${kind}-${state}`, state }, {
    prepare: async () => {
      await evaluate(cdp, resetScroll)
      await Bun.sleep(150)

      if (state === "playing" && context.rewindPlayingDrags) await seekToStart(cdp)
      before = await clipOf(cdp, clipInLane(2))
      barWidth = z.number().parse(await evaluate(cdp, pixelsPerBar))
      const viewport = await rectOf(cdp, viewportRect)
      const laneStep = z.number().parse(await evaluate(cdp, `${laneTop(4)} - ${laneTop(2)}`))

      check(Number.isFinite(barOf(before)), `the clip label has no bar (${before.label})`)
      // A clip moves only when pressed on its title bar.
      from = { x: viewport.left + (viewport.right - viewport.left) * 0.2, y: before.titleY }
      to = kind === "along" ? { x: from.x + barWidth * 2.2, y: from.y } : { x: from.x + barWidth * 0.5, y: from.y + laneStep }
    },
    gesture: async () => {
      // Across goes to the other lane and comes back before the release: dropped on another clip, master removes the dragged clip
      // and the branch keeps it, so a drop there would measure two different gestures and change the fixture.
      await dragThrough(cdp, from, kind === "along" ? [to] : [to, from], legMs(context, 1500), {
        onLeg: async (leg) => {
          if (kind === "across" && leg === 0) midTop = z.number().nullable().parse(await evaluate(cdp, `${clipById(before.id)}?.top ?? null`)) ?? Number.POSITIVE_INFINITY
        },
      })
      moved = true
    },
    verify: async () => {
      await Bun.sleep(400)
      const after = await clipOf(cdp, clipById(before.id))

      if (kind === "across") {
        check(moved && midTop - before.top > (to.y - from.y) * 0.5, `the clip was ${(midTop - before.top).toFixed(0)} px lower mid-drag (infinite: master takes the element out of the lane while it hovers another clip), the pointer moved ${(to.y - from.y).toFixed(0)} px`)
        check(after.lane === before.lane && barOf(after) === barOf(before), `the clip did not come back (bar ${barOf(after)} in lane ${after.lane}, was bar ${barOf(before)} in lane ${before.lane})`)

        return
      }

      check(moved && barOf(after) >= barOf(before) + 1, `the clip is at bar ${barOf(after)}, was bar ${barOf(before)}`)
    },
    restore: async () => {
      if (kind === "across") return

      const after = await clipOf(cdp, clipById(before.id))
      const start = { x: to.x, y: after.titleY }

      await dragThrough(cdp, start, [{ x: from.x, y: start.y }], 600)
      await Bun.sleep(400)
      const restored = await clipOf(cdp, clipById(before.id))

      check(restored.lane === before.lane && barOf(restored) === barOf(before), `the clip was not put back (bar ${barOf(restored)} in lane ${restored.lane}, was bar ${barOf(before)} in lane ${before.lane})`)
    },
  })
}

const plain = (context: Context) => {
  let before = 0

  return measure(context, { name: "playback-plain", state: "playing" }, {
    prepare: async () => { before = await playhead(context.cdp) },
    gesture: async () => { await Bun.sleep(legMs(context, 4000)) },
    verify: async ({ elapsedMs }) => {
      const advanced = await playhead(context.cdp) - before

      check(advanced > elapsedMs / 1000 * 0.5, `the playhead advanced ${advanced.toFixed(2)} s in ${(elapsedMs / 1000).toFixed(2)} s`)
    },
  })
}

// Press Play with the playhead at the start: input to first changed playhead, to first signal at the output, and the longest following frame.
const pressPlay = async (context: Context): Promise<Measured> => {
  const { cdp } = context
  const interaction: Interaction = { name: "play-press", state: "paused" }

  await Bun.sleep(500)
  await seekToStart(cdp)
  const button = z.object({ x: z.number(), y: z.number() }).parse(await evaluate(cdp, buttonCenter("Play")))
  const events = context.trace ? await traceStart(cdp, traceCategories) : []
  await context.observe?.start(interaction.name)
  const armed = cdp.send("Runtime.evaluate", { expression: "window.__ix.armPlay()", awaitPromise: true, returnByValue: true })

  await Bun.sleep(50)
  await click(cdp, button)
  const reply = await armed

  await context.observe?.stop(interaction.name)

  if (reply.exceptionDetails) throw new Error(`Play timing failed: ${JSON.stringify(reply.exceptionDetails).slice(0, 300)}`)

  if (context.trace) await traceEnd(cdp)
  const play = playSchema.parse(reply.result.value)

  check(play.firstPlayheadMs !== null && play.firstPlayheadMs >= 0, "the playhead never moved after Play")
  check(play.firstAudioMs !== null, "no signal reached the audio output after Play")
  await context.shot(interaction.name)

  return { name: interaction.name, state: interaction.state, intervalsMs: [], longTasks: [], slowInputs: [], loaf: [], play, trace: context.trace ? summarizeTraceFrames(events) : undefined }
}

// One pass over every interaction, paused ones first. Playback is stopped at the end.
// PERF_ONLY=<text> keeps only the interactions whose name contains the text (play-press always runs: it starts playback for the playing ones).
export const runPass = async (context: Context): Promise<Measured[]> => {
  const { cdp } = context
  const results: Measured[] = []

  const steps: readonly (readonly [string, () => Promise<Measured>])[] = [
    ["scrub-paused", () => scrub(context, "paused")],
    ["zoom-paused", () => zoom(context, "paused")],
    ["scroll-h-paused", () => scrollGesture(context, "paused", "horizontal")],
    ["scroll-v-paused", () => scrollGesture(context, "paused", "vertical")],
    ["drag-along-paused", () => drag(context, "paused", "along")],
    ["drag-across-paused", () => drag(context, "paused", "across")],
    ["play-press", () => pressPlay(context)],
    ["scrub-playing", () => scrub(context, "playing")],
    ["zoom-playing", () => zoom(context, "playing")],
    ["scroll-h-playing", () => scrollGesture(context, "playing", "horizontal")],
    ["scroll-v-playing", () => scrollGesture(context, "playing", "vertical")],
    ["drag-along-playing", () => drag(context, "playing", "along")],
    ["drag-across-playing", () => drag(context, "playing", "across")],
    ["playback-plain", () => plain(context)],
  ]

  await pause(cdp)
  await seekToStart(cdp)

  for (const [name, run] of steps) {
    if (only === undefined || name === "play-press" || name.includes(only)) results.push(await run())
  }

  await pause(cdp)

  return results
}

export const frameMetrics = (measured: readonly Measured[], budgetMs: number) => summarizeFrames(measured.flatMap((entry) => entry.intervalsMs), budgetMs)
