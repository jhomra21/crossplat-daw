// Reads one CDP trace written by measure.ts and finds the renderer main thread; shared by analyze, steady and threads.
import path from "node:path"
import { z } from "zod"

const eventSchema = z.looseObject({
  name: z.string(),
  ph: z.string(),
  pid: z.number().default(0),
  tid: z.number().default(0),
  ts: z.number().default(0),
  dur: z.number().default(0),
  args: z.looseObject({ name: z.string().optional(), data: z.looseObject({ functionName: z.string().optional() }).optional() }).optional(),
})

export type TraceEvent = z.infer<typeof eventSchema>

const traceSchema = z.object({ traceEvents: z.array(z.unknown()) })

export const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0)
export const round2 = (value: number) => Math.round(value * 100) / 100

export const percentile = (values: readonly number[], fraction: number) => {
  const sorted = values.toSorted((a, b) => a - b)

  return sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0
}

export const readTrace = async (file: string): Promise<TraceEvent[]> =>
  traceSchema.parse(await Bun.file(file).json()).traceEvents.flatMap((event) => {
    const parsed = eventSchema.safeParse(event)

    return parsed.success ? [parsed.data] : []
  })

export const tracePath = (outDirectory: string, name: string) => path.join(outDirectory, `${name}.trace.json`)

const threadKey = (event: TraceEvent) => `${event.pid}:${event.tid}`

export const threadNames = (events: readonly TraceEvent[]) =>
  new Map(events.flatMap((event): [string, string][] => event.ph === "M" && event.name === "thread_name" ? [[threadKey(event), event.args?.name ?? ""]] : []))

export const processNames = (events: readonly TraceEvent[]) =>
  new Map(events.flatMap((event): [number, string][] => event.ph === "M" && event.name === "process_name" ? [[event.pid, event.args?.name ?? ""]] : []))

// The renderer main thread is the CrRendererMain thread with the most events (the page; other renderers are idle).
export const rendererMain = (events: readonly TraceEvent[]) => {
  const names = threadNames(events)
  const counts = new Map<string, number>()

  for (const event of events) counts.set(threadKey(event), (counts.get(threadKey(event)) ?? 0) + 1)
  const key = [...counts.keys()].filter((candidate) => names.get(candidate) === "CrRendererMain").toSorted((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0))[0]

  if (key === undefined) throw new Error("Trace has no CrRendererMain thread.")
  const complete = events.filter((event) => threadKey(event) === key && event.ph === "X")
  const runTasks = complete.filter((event) => event.name === "RunTask").toSorted((a, b) => a.ts - b.ts)
  const first = runTasks[0]
  const last = runTasks.at(-1)

  if (!first || !last) throw new Error("Renderer main thread has no RunTask.")

  return { key, complete, runTasks, windowS: (last.ts + last.dur - first.ts) / 1e6 }
}

export const within = (outer: TraceEvent, inner: TraceEvent) => inner.ts >= outer.ts && inner.ts <= outer.ts + outer.dur
