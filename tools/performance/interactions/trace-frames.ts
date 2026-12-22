// Presented and dropped frames from a Chromium trace. rAF spacing only shows the page's main thread; the compositor can drop
// frames that rAF never sees (a late raster, a late GPU swap), and PipelineReporter is the compositor's own account of each frame.
import { z } from "zod"

export const traceCategories = "toplevel,benchmark,cc,viz,devtools.timeline,disabled-by-default-devtools.timeline.frame"

const eventSchema = z.looseObject({
  name: z.string(),
  ph: z.string(),
  pid: z.number().default(0),
  ts: z.number().default(0),
  args: z.looseObject({
    name: z.string().optional(),
    // The compositor writes the frame's outcome on the begin event; the end event carries nothing.
    frame_reporter: z.looseObject({ state: z.string().optional(), reason: z.string().optional() }).optional(),
  }).optional(),
})

export const summarizeTraceFrames = (raw: readonly unknown[]) => {
  const events = raw.flatMap((event) => {
    const parsed = eventSchema.safeParse(event)

    return parsed.success ? [parsed.data] : []
  })

  const rendererPids = new Set(events.flatMap((event) => event.ph === "M" && event.name === "thread_name" && event.args?.name === "CrRendererMain" ? [event.pid] : []))
  const counts = Map.groupBy(events.filter((event) => rendererPids.has(event.pid)), (event) => event.pid)
  const pid = [...counts].toSorted((a, b) => b[1].length - a[1].length)[0]?.[0]

  if (pid === undefined) throw new Error("The trace has no renderer main thread.")

  const reporter = events.filter((event) => event.pid === pid && event.name === "PipelineReporter")
  const reports = reporter.filter((event) => event.ph === "b" && event.args?.frame_reporter?.state !== undefined)
  const states = Object.groupBy(reports, (event) => event.args?.frame_reporter?.state ?? "unknown")
  const count = (state: string) => states[state]?.length ?? 0
  const dropped = states["STATE_DROPPED"] ?? []
  const presented = count("STATE_PRESENTED_ALL") + count("STATE_PRESENTED_PARTIAL")

  if (presented + dropped.length === 0) throw new Error(`The trace holds no presented or dropped frame reports (${reports.length} reports in all).`)

  return {
    presented,
    dropped: dropped.length,
    droppedByMainThread: dropped.filter((event) => event.args?.frame_reporter?.reason === "REASON_MAIN_THREAD").length,
    droppedByCompositor: dropped.filter((event) => event.args?.frame_reporter?.reason !== "REASON_MAIN_THREAD").length,
    stateCounts: Object.fromEntries(Object.entries(states).map(([state, list]) => [state, list?.length ?? 0])),
    droppedShare: dropped.length / (presented + dropped.length),
  }
}
