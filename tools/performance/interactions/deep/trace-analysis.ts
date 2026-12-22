// What one Chromium trace window says: time per thread, main-thread time per frame by kind, long tasks, forced layouts,
// frame outcomes, input latency and painted area. Events are the raw trace events of one gesture window.
import { z } from "zod"
import { summarizeTraceFrames } from "../trace-frames"
import type { Resolver } from "./source-names"

const eventSchema = z.looseObject({
  name: z.string(),
  ph: z.string(),
  pid: z.number().default(0),
  tid: z.number().default(0),
  ts: z.number().default(0),
  dur: z.number().optional(),
  id: z.union([z.string(), z.number()]).optional(),
  id2: z.looseObject({ local: z.string().optional() }).optional(),
  args: z.looseObject({}).default({}),
})

type TraceEvent = z.infer<typeof eventSchema>

const stackFrameSchema = z.looseObject({ functionName: z.string().default(""), url: z.string().default(""), lineNumber: z.number().default(0), columnNumber: z.number().default(0) })
const stackHolderSchema = z.looseObject({ stackTrace: z.array(stackFrameSchema).optional() })

export type TimeKind = "scripting" | "style" | "layout" | "paint" | "composite" | "gc" | "other"

const kindOf = (name: string): TimeKind => {
  if (/^(FunctionCall|EvaluateScript|v8\.run|v8\.compile|v8\.callFunction|v8\.callModuleMethod|v8\.evaluateModule|FireAnimationFrame|TimerFire|RunMicrotasks|EventDispatch|FireIdleCallback|V8\.Execute|ResourceFinish|MessageEvent|XHRReadyStateChange)/.test(name)) return "scripting"

  if (/^(UpdateLayoutTree|RecalculateStyles|ScheduleStyleRecalculation)/.test(name)) return "style"

  if (/^(Layout|IntersectionObserverController|ResizeObserver)/.test(name)) return "layout"

  if (/^(Paint|PrePaint|UpdateLayer|Layerize|PaintImage|RasterTask|ImageDecodeTask|Decode)/.test(name)) return "paint"

  if (/^(Commit|CompositeLayers|ProxyMain|ProxyImpl|BeginMainThreadFrame|ActivateLayerTree|Animation|HitTest)/.test(name)) return "composite"

  if (/(GC|Scavenge|MarkCompact|MinorMC)/.test(name)) return "gc"

  return "other"
}

const complete = (events: readonly TraceEvent[]) => events.filter((event) => event.ph === "X" && event.dur !== undefined)

// Self time per event: its duration minus its direct children's, over one thread's complete events in nesting order.
const selfTimes = (events: readonly TraceEvent[]) => {
  const ordered = events.toSorted((a, b) => a.ts - b.ts || (b.dur ?? 0) - (a.dur ?? 0))
  const stack: { end: number; event: TraceEvent; children: number }[] = []
  const result: { event: TraceEvent; self: number; topLevel: boolean }[] = []

  const finish = () => {
    const done = stack.pop()

    if (!done) return
    const duration = done.event.dur ?? 0

    result.push({ event: done.event, self: Math.max(0, duration - done.children), topLevel: stack.length === 0 })
    const parent = stack.at(-1)

    if (parent) parent.children += duration
  }

  for (const event of ordered) {
    while (stack.length > 0 && (stack.at(-1)?.end ?? 0) <= event.ts) finish()
    stack.push({ end: event.ts + (event.dur ?? 0), event, children: 0 })
  }

  while (stack.length > 0) finish()

  return result
}

const percentile = (values: readonly number[], fraction: number) => values.length === 0 ? 0 : values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * fraction))] ?? 0
const round = (value: number, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits

export const analyzeTrace = async (raw: readonly unknown[], resolve: Resolver) => {
  const events = raw.flatMap((event) => {
    const parsed = eventSchema.safeParse(event)

    return parsed.success ? [parsed.data] : []
  })

  const threadNames = new Map<string, string>()
  const processNames = new Map<number, string>()

  for (const event of events) {
    if (event.ph !== "M") continue
    const name = z.string().safeParse(event.args["name"])

    if (!name.success) continue

    if (event.name === "thread_name") threadNames.set(`${event.pid}:${event.tid}`, name.data)

    if (event.name === "process_name") processNames.set(event.pid, name.data)
  }

  const eventsPerThread = new Map<string, number>()

  for (const event of events) eventsPerThread.set(`${event.pid}:${event.tid}`, (eventsPerThread.get(`${event.pid}:${event.tid}`) ?? 0) + 1)
  const mainThreads = [...threadNames].flatMap(([key, name]) => name === "CrRendererMain" ? [key] : [])
  const mainKey = mainThreads.toSorted((a, b) => (eventsPerThread.get(b) ?? 0) - (eventsPerThread.get(a) ?? 0))[0]

  if (!mainKey) throw new Error("The trace has no renderer main thread.")
  const rendererPid = Number(mainKey.split(":")[0])
  const byThread = Map.groupBy(complete(events), (event) => `${event.pid}:${event.tid}`)
  let first = Number.POSITIVE_INFINITY
  let last = 0

  for (const event of events) {
    if (event.ts > 0) first = Math.min(first, event.ts)
    last = Math.max(last, event.ts + (event.dur ?? 0))
  }

  const windowMs = (last - first) / 1000

  // Busy time per thread: the sum of its top-level events, the time the thread was not idle.
  const threads: Record<string, number> = {}

  for (const [key, list] of byThread) {
    const name = threadNames.get(key) ?? key
    const owner = processNames.get(Number(key.split(":")[0])) ?? "?"
    const busy = selfTimes(list).filter((entry) => entry.topLevel).reduce((total, entry) => total + (entry.event.dur ?? 0), 0) / 1000

    if (busy >= 1) threads[`${owner} / ${name}`] = round((threads[`${owner} / ${name}`] ?? 0) + busy)
  }

  const mainSelf = selfTimes(byThread.get(mainKey) ?? [])
  const kinds: Record<TimeKind, number> = { scripting: 0, style: 0, layout: 0, paint: 0, composite: 0, gc: 0, other: 0 }
  const byName = new Map<string, number>()

  for (const entry of mainSelf) {
    kinds[kindOf(entry.event.name)] += entry.self / 1000
    byName.set(entry.event.name, (byName.get(entry.event.name) ?? 0) + entry.self / 1000)
  }

  const frames = (() => {
    try { return summarizeTraceFrames(raw) } catch { return undefined }
  })()

  const frameCount = frames ? frames.presented + frames.dropped : 0
  const longTasks = mainSelf.filter((entry) => entry.topLevel && (entry.event.dur ?? 0) > 50_000).toSorted((a, b) => (b.event.dur ?? 0) - (a.event.dur ?? 0))

  const mainEvents = byThread.get(mainKey) ?? []

  const longTaskDetail = longTasks.slice(0, 5).map((entry) => {
    const start = entry.event.ts
    const end = start + (entry.event.dur ?? 0)
    const inside = mainEvents.filter((event) => event.ts >= start && event.ts + (event.dur ?? 0) <= end && event !== entry.event)
    const biggest = inside.toSorted((a, b) => (b.dur ?? 0) - (a.dur ?? 0)).slice(0, 3).map((event) => `${event.name} ${round((event.dur ?? 0) / 1000)} ms`)

    return { ms: round((entry.event.dur ?? 0) / 1000), biggest }
  })

  const forced = new Map<string, { count: number; ms: number }>()
  let forcedCount = 0
  let forcedMs = 0

  for (const event of mainEvents) {
    if (event.name !== "Layout" && event.name !== "UpdateLayoutTree") continue
    const data = stackHolderSchema.safeParse(event.args["beginData"])
    const frame = data.success ? data.data.stackTrace?.[0] : undefined

    if (!frame) continue
    forcedCount += 1
    forcedMs += (event.dur ?? 0) / 1000
    const key = `${event.name} from ${frame.functionName || "(anonymous)"} @ ${await resolve(frame.url, frame.lineNumber + 1, frame.columnNumber)}`
    const entry = forced.get(key) ?? { count: 0, ms: 0 }

    forced.set(key, { count: entry.count + 1, ms: entry.ms + (event.dur ?? 0) / 1000 })
  }

  const styleEvents = mainEvents.filter((event) => event.name === "UpdateLayoutTree")

  const elementCounts = styleEvents.flatMap((event) => {
    const count = z.number().safeParse(event.args["elementCount"])

    return count.success ? [count.data] : []
  })

  const layoutEvents = mainEvents.filter((event) => event.name === "Layout")

  // EventLatency: the compositor's own input-to-presentation time for each input event.
  const latencyStarts = new Map<string, number>()
  const latencies: number[] = []

  for (const event of events) {
    if (event.name !== "EventLatency") continue
    const id = event.id2?.local ?? String(event.id ?? "")

    if (event.ph === "b") latencyStarts.set(id, event.ts)
    else if (event.ph === "e") {
      const begin = latencyStarts.get(id)

      if (begin !== undefined) latencies.push((event.ts - begin) / 1000)
    }
  }

  const paints = events.filter((event) => event.pid === rendererPid && event.name === "Paint")

  const perFrame = (value: number) => frameCount === 0 ? null : round(value / frameCount, 2)

  return {
    windowMs: round(windowMs),
    frames: frames ? { presented: frames.presented, dropped: frames.dropped, droppedShare: round(frames.droppedShare, 3), droppedByMainThread: frames.droppedByMainThread, droppedByCompositor: frames.droppedByCompositor, states: frames.stateCounts } : null,
    threadBusyMs: Object.fromEntries(Object.entries(threads).toSorted((a, b) => b[1] - a[1]).slice(0, 14)),
    mainThreadMs: Object.fromEntries(Object.entries(kinds).map(([kind, ms]) => [kind, round(ms)])),
    mainThreadMsPerFrame: Object.fromEntries(Object.entries(kinds).map(([kind, ms]) => [kind, perFrame(ms)])),
    topMainEventsSelfMs: Object.fromEntries([...byName].toSorted((a, b) => b[1] - a[1]).slice(0, 12).map(([name, ms]) => [name, round(ms)])),
    longTasks: { count: longTasks.length, totalMs: round(longTasks.reduce((total, entry) => total + (entry.event.dur ?? 0) / 1000, 0)), worst: longTaskDetail },
    forcedLayouts: { count: forcedCount, ms: round(forcedMs), top: [...forced].toSorted((a, b) => b[1].ms - a[1].ms).slice(0, 6).map(([site, value]) => ({ site, count: value.count, ms: round(value.ms) })) },
    styleRecalcs: { count: styleEvents.length, elements: elementCounts.reduce((total, count) => total + count, 0), largest: Math.max(0, ...elementCounts) },
    layouts: { count: layoutEvents.length, ms: round(layoutEvents.reduce((total, event) => total + (event.dur ?? 0) / 1000, 0)) },
    paints: { count: paints.length },
    inputToPaintMs: latencies.length === 0 ? null : { count: latencies.length, p50: round(percentile(latencies, 0.5)), p95: round(percentile(latencies, 0.95)), max: round(Math.max(...latencies)) },
  }
}
