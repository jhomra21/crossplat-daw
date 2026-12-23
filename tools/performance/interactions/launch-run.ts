// One run: a fresh browser, the fixture opened, then either the interactions (frames or trace) or the memory phases.
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { z } from "zod"
import { median } from "../baseline/stats"
import { withProductionBrowserServer } from "../browser-harness"
import { currentLoad, foreignCpuPercent, readProcessRows, type ProcessFootprint } from "../contract/machine"
import type { Fixture } from "../contract/spec"
import type { Verify } from "../stress/fixture"
import { evaluate, type Cdp } from "../profile/cdp"
import { click } from "./input"
import { pause, runPass, seekToStart, type Context, type Measured } from "./interactions"
import { buttonCenter } from "./page-scripts"
import { memoryKind, readTreeMemory, treeCpu } from "./process-tree"
import type { RunResult } from "./result"
import { assertDiskSpace, forcedHeapMb, openSession, type Session } from "./session"
import { checkPlayback } from "./playback-check"
import { cpuByPart, footprintByPart, parts, workerCount } from "./process-parts"
import { summarizeFrames } from "./stats"

export type LaunchKind = "frames" | "trace" | "memory"

// Counters from the audio engine that a run reads next to its frame times: the page-side observer is installed before the app starts,
// `begin` runs once the project is open and returns the function that ends the reading and gives the run's metrics.
export type Health = {
  readonly installScript: string
  readonly begin: (session: Session) => Promise<() => Promise<Record<string, number>>>
}

export type LaunchInput = {
  // "desktop": the packaged app; `browser` is its executable and `dist` is unused.
  readonly target?: "web" | "desktop"
  readonly fixture?: Fixture
  // "refused": the project is expected to be over an engine limit; Play is tried once and, when it is refused, only the paused interactions run.
  // "skipped": Play is never pressed, so a start that is still pending cannot begin inside a measured gesture.
  readonly playback?: "plays" | "refused" | "skipped"
  readonly dragLanes?: { readonly from: number; readonly to: number }
  readonly verify?: Verify
  readonly health?: Health
  readonly dist: string
  readonly kind: LaunchKind
  readonly browser: string
  readonly outDirectory: string
  readonly label: string
  readonly expectHz: number | undefined
  // Measured passes over every interaction; one extra pass first warms the page and is discarded.
  readonly passes: number
  // Scales gesture lengths; 1 is the real check, less is a pilot.
  readonly scale: number
  readonly warmup: boolean
  readonly screenshots: boolean
}

// The fixture import leaves memory that the browser frees over the next seconds; idle is read after it has.
const idleSettleMs = 20_000
const afterSettleMs = 15_000
const playingSettleMs = 10_000
const playingWindowMs = 15_000
const repeatCycles = 2

const playsBack = (input: LaunchInput) => input.playback === undefined || input.playback === "plays"

const interactionMetrics = (passes: readonly (readonly Measured[])[], budgetMs: number) => {
  const metrics: Record<string, number> = {}
  const names = passes[0]?.map((entry) => entry.name) ?? []

  for (const name of names) {
    const entries = passes.flatMap((pass) => pass.filter((entry) => entry.name === name))
    const intervals = entries.flatMap((entry) => entry.intervalsMs)
    const plays = entries.flatMap((entry) => entry.play ? [entry.play] : [])

    if (plays.length > 0) {
      metrics[`${name}.firstPlayheadMs`] = median(plays.map((play) => play.firstPlayheadMs ?? Number.NaN))
      metrics[`${name}.firstAudioMs`] = median(plays.map((play) => play.firstAudioMs ?? Number.NaN))
      metrics[`${name}.worstFrameMs`] = median(plays.map((play) => play.worstFrameMs))
      continue
    }

    const frames = summarizeFrames(intervals, budgetMs)

    for (const [measure, value] of Object.entries(frames)) metrics[`${name}.${measure}`] = value
    metrics[`${name}.longTaskCount`] = entries.reduce((total, entry) => total + entry.longTasks.length, 0) / entries.length
    metrics[`${name}.longTaskMs`] = entries.reduce((total, entry) => total + entry.longTasks.reduce((sum, value) => sum + value, 0), 0) / entries.length
  }

  return metrics
}

const traceMetrics = (passes: readonly (readonly Measured[])[]) => {
  const metrics: Record<string, number> = {}

  for (const name of new Set(passes.flatMap((pass) => pass.map((entry) => entry.name)))) {
    const traces = passes.flatMap((pass) => pass.filter((entry) => entry.name === name).flatMap((entry) => entry.trace ? [entry.trace] : []))
    const presented = traces.reduce((total, trace) => total + trace.presented, 0)
    const dropped = traces.reduce((total, trace) => total + trace.dropped, 0)

    metrics[`${name}.droppedShare`] = presented + dropped === 0 ? 0 : dropped / (presented + dropped)
    metrics[`${name}.presentedFrames`] = presented / traces.length
    metrics[`${name}.droppedFrames`] = dropped / traces.length
  }

  return metrics
}

const interactionRun = async (session: Session, input: LaunchInput, trace: boolean) => {
  const screens = path.join(input.outDirectory, `${input.label}-screens`)

  if (input.screenshots) await mkdir(screens, { recursive: true })

  const context = (): Context => ({
    playback: playsBack(input),
    dragLanes: input.dragLanes,
    cdp: session.cdp(),
    budgetMs: session.screen.budgetMs,
    scale: input.scale,
    trace,
    shot: async (name) => {
      if (!input.screenshots) return
      const shot = z.object({ data: z.string() }).parse(await session.cdp().send("Page.captureScreenshot", { format: "jpeg", quality: 60 }))

      await writeFile(path.join(screens, `${name}.jpg`), Buffer.from(shot.data, "base64"))
    },
  })

  if (input.warmup) await runPass({ ...context(), shot: async () => undefined })
  const passes: Measured[][] = []

  for (let pass = 0; pass < input.passes; pass += 1) passes.push(await runPass(context()))

  return { passes, metrics: trace ? traceMetrics(passes) : interactionMetrics(passes, session.screen.budgetMs) }
}

const pressPlayAndDetach = async (session: Session) => {
  const cdp = await session.attach()

  await pause(cdp)
  await seekToStart(cdp)
  await click(cdp, z.object({ x: z.number(), y: z.number() }).parse(await evaluate(cdp, buttonCenter("Play"))))
  await evaluate(cdp, "new Promise((resolve)=>{const t=setInterval(()=>{if(document.querySelector(\"button[aria-label='Pause']\")){clearInterval(t);resolve(true)}},50)})")
  session.detach()
}

// Memory: idle, playing and after repeated use, with CDP detached while the process tree is read, as the contract harness does.
const memoryRun = async (session: Session, input: LaunchInput) => {
  const tree = () => readTreeMemory(session.pid)
  const detail: Record<string, ProcessFootprint[]> = {}
  const idleHeapMb = await forcedHeapMb(session.cdp())

  session.detach()
  await Bun.sleep(idleSettleMs)
  const idle = await tree()

  detail.idle = idle.processes

  const repeat = async (cdp: Cdp) => {
    const context: Context = { playback: playsBack(input), dragLanes: input.dragLanes, cdp, budgetMs: session.screen.budgetMs, scale: Math.min(input.scale, 0.5), trace: false, shot: async () => undefined }

    for (let cycle = 0; cycle < repeatCycles; cycle += 1) await runPass(context)
    await pause(cdp)
    const afterHeapMb = await forcedHeapMb(cdp)

    session.detach()
    await Bun.sleep(afterSettleMs)
    const after = await tree()

    detail.afterRepeat = after.processes

    return {
      "memory.idleMb": idle.totalMb,
      "memory.afterRepeatMb": after.totalMb,
      "memory.growthMb": after.totalMb - idle.totalMb,
      "memory.heapIdleMb": idleHeapMb,
      "memory.heapAfterRepeatMb": afterHeapMb,
      "memory.heapGrowthMb": afterHeapMb - idleHeapMb,
    }
  }

  // A refused project has no playing reading; the paused interactions are still repeated to show growth.
  if (!playsBack(input)) return { detail, metrics: await repeat(await session.attach()) }

  await pressPlayAndDetach(session)
  await Bun.sleep(playingSettleMs)
  const cpu = await treeCpu(session.pid, playingWindowMs, () => Bun.sleep(playingWindowMs))
  const playing = await tree()

  detail.playing = playing.processes
  const reattached = await session.attach()

  if (!(await evaluate(reattached, "document.querySelector(\"button[aria-label='Pause']\")!==null"))) throw new Error("Playback ended before the memory window closed.")
  const repeated = await repeat(reattached)
  const playingParts = footprintByPart(playing.processes)
  const cpuParts = cpuByPart(cpu.byType)

  const partMetrics = Object.fromEntries([
    ["memory.vst3WorkerCount", workerCount(playing.processes)],
    ...parts.flatMap((part) => [[`memory.playing.${part}Mb`, playingParts[part]], [`cpu.playing.${part}Percent`, cpuParts[part]]]),
  ])

  return {
    detail: { ...detail, cpuByType: cpu.byType },
    metrics: {
      ...partMetrics,
      ...repeated,
      "memory.playingMb": playing.totalMb,
      "cpu.playingPercent": cpu.total,
    },
  }
}

// Without a Convex URL at build time the production app throws at startup and never shows "New project".
const assertConvexUrl = async (dist: string) => {
  const files = await readdir(path.join(dist, "assets"))
  const hasUrl = await Promise.all(files.filter((file) => file.endsWith(".js")).map(async (file) => (await Bun.file(path.join(dist, "assets", file)).text()).includes("convex.cloud")))

  if (!hasUrl.includes(true)) throw new Error(`${dist} was built without VITE_CONVEX_URL: build with VITE_CONVEX_URL=https://fixture.convex.cloud NODE_ENV=production bun run build.`)
}

export const runLaunch = async (input: LaunchInput): Promise<RunResult> => {
  await assertDiskSpace()

  if (input.target !== "desktop") await assertConvexUrl(input.dist)

  const runtimeDirectory = await mkdtemp(path.join(tmpdir(), "perf-ix-runtime-"))
  const runtimePath = path.join(runtimeDirectory, "runtime.js")

  await writeFile(runtimePath, "export {}\n")

  const measure = async (rootUrl: string) => {
      const startedAt = performance.now()
      const rowsBefore = await readProcessRows()
      const load = currentLoad()
      const session = await openSession({ browser: input.browser, rootUrl, fixture: input.fixture ?? "30-track", target: input.target, expectHz: input.expectHz, extraInstallScript: input.health?.installScript })

      try {
        const finishHealth = await input.health?.begin(session)
        const stored = await input.verify?.stored(session.cdp())
        const refused = input.playback === "skipped" ? undefined : await checkPlayback(session.cdp())

        if (playsBack(input) && refused?.refused) throw new Error(`Playback was refused for a project expected to play: ${refused.message}`)

        if (input.playback === "refused" && !refused?.refused) throw new Error("Playback started for a project expected to be refused: the limits table is out of date.")

        const sound = playsBack(input) ? await input.verify?.sound(session.cdp()) : undefined
        const body = input.kind === "memory" ? await memoryRun(session, input) : await interactionRun(session, input, input.kind === "trace").then(({ passes, metrics }) => ({ metrics, detail: { passes: passes.map((pass) => pass.map(({ name, loaf, slowInputs }) => ({ name, loaf: loaf.slice(0, 8), slowInputs: slowInputs.length }))) } }))
        const health = await finishHealth?.()
        const foreign = foreignCpuPercent(rowsBefore, await readProcessRows(), [session.pid, process.pid], (performance.now() - startedAt) / 1000)

        const metrics: Record<string, number> = { ...body.metrics, ...health, ...stored, ...sound, "load.importMs": session.load.importMs, "load.openMs": session.load.openMs }

        if (refused) metrics["audio.refused"] = refused.refused ? 1 : 0

        return {
          kind: input.kind,
          platform: process.platform,
          memoryKind,
          dist: input.dist,
          hz: session.screen.hz,
          budgetMs: session.screen.budgetMs,
          loadAverage1m: load,
          foreignCpuPercent: foreign.percent,
          metrics,
          detail: { screen: session.screen, foreignTop: foreign.top, playbackMessage: refused?.message, ...body.detail },
        }
      } finally {
        await session.quit()
      }
  }

  try {
    return input.target === "desktop" ? await measure("daw://app/") : await withProductionBrowserServer(path.resolve(input.dist), runtimePath, (server) => measure(server.url.toString()))
  } finally {
    await rm(runtimeDirectory, { recursive: true, force: true })
  }
}
