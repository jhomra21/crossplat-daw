// Memory over one session: heap snapshots after a forced GC at open, after playback, after 10 repeats of every interaction and after
// the project is closed; allocation sampling during playback and dragging; a memory-infra dump and the process tree at each point.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { connectCdp, evaluate, heapSnapshotToFile, memoryDumpSummary } from "../../profile/cdp"
import { click } from "../input"
import { pause, runPass, seekToStart, type Context } from "../interactions"
import { buttonCenter } from "../page-scripts"
import { readTreeMemory } from "../process-tree"
import { forcedHeapMb, openSession, type Session } from "../session"
import { brief, compareClasses, loadHeap, summarizeHeap, type HeapSummary } from "./heap-analysis"
import type { Resolver } from "./source-names"

const repeats = Number(Bun.env.DEEP_REPEATS ?? "10")
const checkpoints = ["a-open-idle", "b-after-playback", "c-after-10-repeats", "d-after-close"] as const
const sampledInteractions = ["scrub-paused", "zoom-paused", "drag-along-paused", "drag-along-playing", "drag-across-paused", "playback-plain"]

const countersSchema = z.object({ documents: z.number(), nodes: z.number(), jsEventListeners: z.number() })

type Checkpoint = {
  readonly jsHeapMbAfterGc: number
  readonly dom: z.infer<typeof countersSchema>
  readonly performanceMetrics: Record<string, number | undefined>
  readonly processTreeFootprintMb: number
  readonly processes: readonly { type: string; mb: number }[]
  readonly memoryInfra: Awaited<ReturnType<typeof memoryDumpSummary>>
}

const metricsSchema = z.object({ metrics: z.array(z.object({ name: z.string(), value: z.number() })) })

type SamplingNode = { callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number }; selfSize: number; children: SamplingNode[] }

const samplingNodeSchema: z.ZodType<SamplingNode> = z.lazy(() => z.object({ callFrame: z.object({ functionName: z.string(), url: z.string(), lineNumber: z.number(), columnNumber: z.number() }), selfSize: z.number(), children: z.array(samplingNodeSchema) }))

// Sampled allocation by function: bytes allocated (including what was collected later) with the function that allocated them.
const summarizeSampling = async (head: SamplingNode, resolve: Resolver) => {
  const bytes = new Map<string, number>()

  const visit = async (node: SamplingNode) => {
    const key = `${node.callFrame.functionName || "(anonymous)"} @ ${await resolve(node.callFrame.url, node.callFrame.lineNumber + 1, node.callFrame.columnNumber)}`

    bytes.set(key, (bytes.get(key) ?? 0) + node.selfSize)

    for (const child of node.children) await visit(child)
  }

  await visit(head)
  const total = [...bytes.values()].reduce((sum, value) => sum + value, 0)

  return { totalMb: Math.round(total / 1024 / 1024 * 10) / 10, top: [...bytes].toSorted((a, b) => b[1] - a[1]).slice(0, 15).map(([name, size]) => ({ name, mb: Math.round(size / 1024 / 1024 * 100) / 100 })) }
}

const startSampling = (session: Session) => session.cdp().send("HeapProfiler.startSampling", { samplingInterval: 16384, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true })

const stopSampling = async (session: Session, resolve: Resolver, file: string) => {
  const { profile } = await session.cdp().send("HeapProfiler.stopSampling")
  const summary = await summarizeSampling(samplingNodeSchema.parse(profile.head), resolve)

  await writeFile(file, JSON.stringify(summary, null, 1))

  return summary
}

const playFor = async (session: Session, seconds: number) => {
  const cdp = session.cdp()

  await seekToStart(cdp)
  await click(cdp, z.object({ x: z.number(), y: z.number() }).parse(await evaluate(cdp, buttonCenter("Play"))))
  await Bun.sleep(seconds * 1000)
}

// The route is left client-side, as navigating away inside the app does, so the page and its heap survive the editor.
const closeProject = async (session: Session) => {
  const cdp = session.cdp()

  await evaluate(cdp, "(()=>{history.pushState({},'','/about');dispatchEvent(new PopStateEvent('popstate'));return true})()")
  const startedAt = performance.now()

  while (await evaluate(cdp, "document.querySelector('[aria-label=\"Playhead position\"]') !== null")) {
    if (performance.now() - startedAt > 15_000) throw new Error("The editor did not unmount after leaving the project route.")
    await Bun.sleep(100)
  }

  await Bun.sleep(5000)
}

export const runMemorySession = async (input: { rootUrl: string; browser: string; directory: string; resolve: Resolver }) => {
  await mkdir(input.directory, { recursive: true })
  const session = await openSession({ browser: input.browser, rootUrl: input.rootUrl, fixture: "30-track", expectHz: undefined })
  const snapshots = new Map<string, string>()
  const points: Record<string, Checkpoint> = {}
  const [port, browserPath] = (await readFile(path.join(session.profile, "DevToolsActivePort"), "utf8")).split("\n")
  const browserCdp = await connectCdp(`ws://127.0.0.1:${port}${browserPath}`)

  const checkpoint = async (label: string) => {
    const cdp = session.cdp()
    const heapMb = await forcedHeapMb(cdp)
    const counters = countersSchema.parse(await cdp.send("Memory.getDOMCounters"))
    const metrics = Object.fromEntries(metricsSchema.parse(await cdp.send("Performance.getMetrics")).metrics.map((metric) => [metric.name, metric.value]))
    const file = path.join(input.directory, `${label}.heapsnapshot`)

    await heapSnapshotToFile(cdp, file)
    snapshots.set(label, file)
    const tree = await readTreeMemory(session.pid)

    points[label] = { jsHeapMbAfterGc: Math.round(heapMb * 10) / 10, dom: counters, performanceMetrics: { nodes: metrics["Nodes"], jsEventListeners: metrics["JSEventListeners"], documents: metrics["Documents"], layoutObjects: metrics["LayoutObjects"] }, processTreeFootprintMb: Math.round(tree.totalMb), processes: tree.processes.map((entry) => ({ type: entry.type, mb: Math.round(entry.footprintMb) })), memoryInfra: await memoryDumpSummary(browserCdp) }
  }

  try {
    await session.cdp().send("Performance.enable")
    await Bun.sleep(20_000)
    await checkpoint(checkpoints[0])

    const samplingResults: Record<string, Awaited<ReturnType<typeof summarizeSampling>>> = {}

    await startSampling(session)
    await playFor(session, 15)
    samplingResults["playback"] = await stopSampling(session, input.resolve, path.join(input.directory, "allocation-playback.json"))
    await pause(session.cdp())
    await checkpoint(checkpoints[1])

    for (let repeat = 0; repeat < repeats; repeat += 1) {
      const sampled = repeat === 0

      const context: Context = {
        cdp: session.cdp(), budgetMs: session.screen.budgetMs, scale: 1, trace: false, shot: async () => undefined,
        observe: sampled ? {
          start: async (name) => { if (sampledInteractions.includes(name) && name !== "playback-plain") await startSampling(session) },
          stop: async (name) => { if (sampledInteractions.includes(name) && name !== "playback-plain") samplingResults[name] = await stopSampling(session, input.resolve, path.join(input.directory, `allocation-${name}.json`)) },
        } : undefined,
      }

      await runPass(context)
    }

    await pause(session.cdp())
    await checkpoint(checkpoints[2])
    await closeProject(session)
    await checkpoint(checkpoints[3])

    const summaries = new Map<string, HeapSummary>()

    for (const label of checkpoints) summaries.set(label, summarizeHeap(await loadHeap(snapshots.get(label) ?? ""), []))
    const [a, b, c, d] = checkpoints.map((label) => summaries.get(label))

    if (!a || !b || !c || !d) throw new Error("A heap summary is missing.")
    const growers = compareClasses(a, c, 6).filter((entry) => entry.mbDelta > 0.05).map((entry) => entry.name)
    const withRetainers = summarizeHeap(await loadHeap(snapshots.get(checkpoints[2]) ?? ""), growers)

    const result = {
      checkpoints: points,
      heap: Object.fromEntries(checkpoints.map((label) => [label, brief(summaries.get(label) ?? a)])),
      growth: { aToB: compareClasses(a, b), bToC: compareClasses(b, c), aToC: compareClasses(a, c), cToD: compareClasses(c, d) },
      retainersOfGrowersAfterRepeats: Object.fromEntries(withRetainers.retainers),
      allocationSampling: samplingResults,
    }

    await writeFile(path.join(input.directory, "memory-summary.json"), JSON.stringify(result, null, 1))

    return result
  } finally {
    browserCdp.close()
    await session.quit()

    if (Bun.env.DEEP_DROP_SNAPSHOTS === "1") for (const file of snapshots.values()) await rm(file, { force: true })
  }
}
