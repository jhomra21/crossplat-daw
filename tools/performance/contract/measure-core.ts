// The measurement protocol both targets share. A set is N launches per kind, because the numbers have conflicting needs:
// timing launches keep DevTools attached and record product marks (three opens each), window launches detach DevTools
// before anything is measured, and the JS heap is read only after a forced GC in its own launch.
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { evaluate, type Cdp } from "../profile/cdp"
import { armAutoPlay, clickPlay, marksNamed, openProjectByName, readMarks, waitForLoadedProject, waitForPlaying, waitForProjectRow, waitUntil, importFixture } from "./drive"
import type { Launched } from "./launch"
import { cpuPercentByType, currentLoad, foreignCpuPercent, footprintMbOfType, quietLoadAverage, readProcessRows, readTreeFootprints, sumFootprintMb } from "./machine"
import { interleave, type Open } from "./protocol"
import { readRecordingContext, writeSummary } from "./report"
import { measureWithRetries, type DiscardEvidence } from "./retry"
import { StepTimeout } from "./timeout"
import { median } from "./stats"
import { fixtures, selectedFixtures, type FixtureName, type RunResult, type SetRecording, type Target } from "./spec"
import { ownedTree } from "../baseline/stats"

export type NumberRecord = Record<string, number>

export type Session = {
  readonly launched: Launched
  readonly rootUrl: string
  readonly urlPrefix: string
  // Attaches DevTools to the first page, installs the target's page scripts and loads rootUrl.
  readonly attachAndLoad: () => Promise<Cdp>
  // Target-specific setup after the fixture is imported (the macOS devices run adds the VST3 here).
  readonly afterImport: (cdp: Cdp, projectId: string) => Promise<void>
  // Wall-clock time at which the project's audio was ready to play, for an open that started at openStartEpochMs.
  readonly readyEpochMs: (cdp: Cdp, openStartEpochMs: number) => Promise<number>
  // Every native commit from the open mark on with the tracks it held, so a partial commit before the ready one shows in the run detail. Optional like the native log.
  readonly commitsAfterOpen?: (openStartEpochMs: number) => readonly { epochMs: number; tracks: number | undefined }[]
  // Waits for the dashboard's own native commit before the timed open. Optional: only the macOS target has a native log.
  readonly awaitDashboardCommit?: (cdp: Cdp) => Promise<void>
  // Snapshots taken outside DevTools around the playing window; the macOS adapter reads host diagnostics here.
  readonly beforePlay: () => Promise<NumberRecord>
  readonly afterPlayStart: (cdp: Cdp) => Promise<NumberRecord>
  // Returns the target's extra metrics for the run (audio clock drift on web, native gates on macOS).
  readonly afterWindow: (cdp: Cdp, state: { before: NumberRecord; started: NumberRecord }) => Promise<NumberRecord>
  readonly close: () => Promise<void>
}

export type Adapter = {
  readonly target: Target
  readonly open: (input: { fixture: FixtureName; marks: boolean }) => Promise<Session>
}

const settleSeconds = Number(Bun.env.PERF_SETTLE_SECONDS ?? "30")
const windowSeconds = Number(Bun.env.PERF_WINDOW_SECONDS ?? "60")
const sleep = (ms: number) => Bun.sleep(ms)
const opensPerTimingLaunch = 3

export const phase = (label: string) => console.log(`[phase ${new Date().toISOString()}] ${label}`)

// Logs one step of the run in progress, so a hang is traceable to the step it stopped in.
type Log = (step: string) => void

// CPU of everything outside the app and harness trees from now until the returned function is called, read with ps at both ends.
const watchForeignCpu = async (pid: number) => {
  const startRows = await readProcessRows()
  const startedAt = performance.now()

  return async () => foreignCpuPercent(startRows, await readProcessRows(), [pid, process.pid], (performance.now() - startedAt) / 1000)
}

const loadProject = async (session: Session, fixture: FixtureName, log: Log) => {
  const spec = fixtures[fixture]
  log("load project")
  const cdp = await session.attachAndLoad()
  const projectId = await importFixture(cdp, { archivePath: spec.archive, tracks: spec.tracks, clips: spec.clips })
  await session.afterImport(cdp, projectId)
  // No observable condition: the local write queue that persists the imported project is not exposed to the page.
  await sleep(2000)
  await cdp.send("Page.navigate", { url: session.rootUrl })
  await waitForProjectRow(cdp, spec.projectName)

  return cdp
}

export const timingRun = async (adapter: Adapter, fixture: FixtureName, run: number, log: Log): Promise<RunResult> => {
  const loadAverage1m = currentLoad()
  const spec = fixtures[fixture]
  log("launch app")
  const session = await adapter.open({ fixture, marks: true })

  try {
    const foreignCpu = await watchForeignCpu(session.launched.pid)
    const cdp = await loadProject(session, fixture, log)
    const opens: Open[] = []
    const openDetails = []

    for (let openIndex = 0; openIndex < opensPerTimingLaunch; openIndex += 1) {
      // Back on the dashboard (a fresh document) between opens, so every open starts from the same state.
      if (openIndex > 0) {
        log(`open ${openIndex + 1}: back to dashboard`)
        await cdp.send("Page.navigate", { url: session.rootUrl })
        await waitForProjectRow(cdp, spec.projectName)
      }

      log(`open ${openIndex + 1}: arm auto play and wait for the dashboard commit`)
      await armAutoPlay(cdp, spec)
      await session.awaitDashboardCommit?.(cdp)
      log(`open ${openIndex + 1}: open project`)
      await openProjectByName(cdp, spec.projectName)
      await waitUntil(cdp, "performance.getEntriesByName('daw:project-open-start').length > 0", 10_000)
      const openStart = marksNamed(await readMarks(cdp), "daw:project-open-start").at(-1)

      if (!openStart) throw new Error("The open mark was not recorded.")
      log(`open ${openIndex + 1}: wait for ready`)
      const readyEpochMs = await session.readyEpochMs(cdp, openStart.epochMs)
      await waitForLoadedProject(cdp, spec)
      opens.push({ openIndex, openToReadyMs: readyEpochMs - openStart.epochMs })
      openDetails.push({ openIndex, marks: await readMarks(cdp), openStartEpochMs: openStart.epochMs, readyEpochMs, commits: session.commitsAfterOpen?.(openStart.epochMs) })
    }

    // Secondary: a fresh document load of the opened project to an interactive editor, from navigation start.
    log("reload the opened project")
    const projectUrl = z.string().parse(await evaluate(cdp, "location.href"))
    await cdp.send("Page.navigate", { url: projectUrl })
    await waitUntil(cdp, "performance.getEntriesByName('daw:editor-interactive').length > 0", 120_000)
    const reload = marksNamed(await readMarks(cdp), "daw:editor-interactive")[0]
    cdp.close()

    const metrics = definedMetrics({ pageLoadToEditorInteractiveMs: reload?.startTime })

    log("foreign CPU read")
    const foreign = await foreignCpu()

    return { target: adapter.target, fixture, kind: "timing", run, loadAverage1m, foreignCpuPercent: foreign.percent, metrics, opens, detail: { startupTrace: session.launched.output().split("\n").filter((line) => line.includes("[benchmark-startup]")), opens: openDetails, reloadMark: reload, foreignTop: foreign.top } }
  } finally {
    await session.close()
  }
}

const definedMetrics = (metrics: Record<string, number | undefined>) => Object.fromEntries(Object.entries(metrics).flatMap(([name, value]) => value === undefined ? [] : [[name, value]]))

// Opens the fixture from the dashboard, presses Play, and detaches DevTools. Returns the data the adapter read around Play.
const openAndPlay = async (session: Session, fixture: FixtureName, log: Log, beforePlay: () => Promise<void>) => {
  const spec = fixtures[fixture]
  let cdp = await loadProject(session, fixture, log)
  log("open project")
  await openProjectByName(cdp, spec.projectName)
  log("wait for the project to load")
  await waitForLoadedProject(cdp, spec)
  cdp.close()
  await beforePlay()
  log("before-play diagnostics")
  const before = await session.beforePlay()
  log("attach for play")
  cdp = await session.launched.attachPage(session.urlPrefix)
  log("click play")
  await clickPlay(cdp)
  log("wait for playing")
  await waitForPlaying(cdp)
  log("after play start")
  const started = await session.afterPlayStart(cdp)
  cdp.close()

  return { before, started }
}

const sampleFootprints = async (pid: number, count: number, spacingMs: number, log: Log, label: string) => {
  const samples = []

  for (let index = 0; index < count; index += 1) {
    log(`${label} ${index + 1}/${count}`)
    const startedAt = performance.now()
    samples.push(await readTreeFootprints(pid))

    if (index < count - 1) await sleep(Math.max(0, spacingMs - (performance.now() - startedAt)))
  }

  return samples
}

const medianSample = (samples: Awaited<ReturnType<typeof sampleFootprints>>, pick: (processes: Awaited<ReturnType<typeof readTreeFootprints>>) => number) => median(samples.map(pick))

const largestOfType = (processes: Awaited<ReturnType<typeof readTreeFootprints>>, type: string) => Math.max(0, ...processes.filter((entry) => entry.type === type).map((entry) => entry.footprintMb))

export const windowRun = async (adapter: Adapter, fixture: FixtureName, run: number, log: Log): Promise<RunResult> => {
  const loadAverage1m = currentLoad()
  log("launch app")
  const session = await adapter.open({ fixture, marks: false })

  try {
    const pid = session.launched.pid
    let idle: Awaited<ReturnType<typeof sampleFootprints>> = []

    // Nothing is attached while the fixture idles, plays, and is measured.
    const { before, started } = await openAndPlay(session, fixture, log, async () => {
      log("idle settle")
      await sleep(settleSeconds * 1000)
      idle = await sampleFootprints(pid, 3, 1000, log, "idle footprint sample")
    })

    log("playing settle")
    await sleep(settleSeconds * 1000)
    log("process table at window start")
    const startAllRows = await readProcessRows()
    const startRows = ownedTree(startAllRows, pid)
    const windowStart = performance.now()
    const playing = await sampleFootprints(pid, 6, 5000, log, "footprint sample")
    await sleep(Math.max(0, windowSeconds * 1000 - (performance.now() - windowStart)))
    log("process table at window end")
    const endAllRows = await readProcessRows()
    const endRows = ownedTree(endAllRows, pid)
    const measuredSeconds = (performance.now() - windowStart) / 1000
    const cpu = cpuPercentByType(startRows, endRows, measuredSeconds)
    const foreign = foreignCpuPercent(startAllRows, endAllRows, [pid, process.pid], measuredSeconds)
    log("attach after window")
    const cdp = await session.launched.attachPage(session.urlPrefix)

    try {
      if (!(await evaluate(cdp, "document.querySelector(\"button[aria-label='Pause']\") !== null"))) throw new Error("The transport stopped playing during the window.")
      log("after-window diagnostics")
      const extra = await session.afterWindow(cdp, { before, started })

      const metrics = {
        footprintIdleTotalMb: medianSample(idle, sumFootprintMb),
        footprintPlayingTotalMb: medianSample(playing, sumFootprintMb),
        footprintPlayingRendererMb: medianSample(playing, (processes) => largestOfType(processes, "renderer")),
        footprintPlayingGpuMb: medianSample(playing, (processes) => footprintMbOfType(processes, "gpu-process")),
        cpuPlayingTotalPercent: cpu.total,
        cpuPlayingRendererPercent: cpu.byType.renderer ?? 0,
        cpuPlayingRendererGpuPercent: (cpu.byType.renderer ?? 0) + (cpu.byType["gpu-process"] ?? 0),
        windowSeconds: measuredSeconds,
        ...extra,
      }

      return { target: adapter.target, fixture, kind: "window", run, loadAverage1m, foreignCpuPercent: foreign.percent, opens: [], metrics: z.record(z.string(), z.number().finite()).parse(metrics), detail: { idle, playing, cpuByType: cpu.byType, processCount: endRows.length, foreignTop: foreign.top } }
    } finally {
      cdp.close()
    }
  } finally {
    await session.close()
  }
}

const heapSchema = z.object({ usedSize: z.number(), totalSize: z.number() })

export const heapRun = async (adapter: Adapter, fixture: FixtureName, run: number, log: Log): Promise<RunResult> => {
  const loadAverage1m = currentLoad()
  log("launch app")
  const session = await adapter.open({ fixture, marks: false })

  try {
    const foreignCpu = await watchForeignCpu(session.launched.pid)
    await openAndPlay(session, fixture, log, async () => undefined)
    log("settle")
    await sleep(settleSeconds * 1000)
    log("attach for heap")
    const cdp = await session.launched.attachPage(session.urlPrefix)

    try {
      log("collect garbage and read heap")
      await cdp.send("HeapProfiler.collectGarbage")
      await cdp.send("HeapProfiler.collectGarbage")
      const heap = heapSchema.parse(await cdp.send("Runtime.getHeapUsage"))

      const foreign = await foreignCpu()

      return { target: adapter.target, fixture, kind: "heap", run, loadAverage1m, foreignCpuPercent: foreign.percent, opens: [], metrics: { jsHeapUsedAfterGcMb: heap.usedSize / 1024 ** 2, jsHeapTotalAfterGcMb: heap.totalSize / 1024 ** 2 }, detail: { foreignTop: foreign.top } }
    } finally {
      cdp.close()
    }
  } finally {
    await session.close()
  }
}

// One fixture, every set at once: launches alternate between the sets (set 1, set 2, set 1, ...) for each run kind, so a drifting
// machine affects them alike. A launch whose foreign CPU is above the limit, or that timed out in a step, is stored as discarded and repeated.
const runFixture = async (adapter: Adapter, fixture: FixtureName, input: { timingRuns: number; windowRuns: number; directories: readonly string[] }) => {
  const directories = input.directories.map((directory) => path.join(directory, `${adapter.target}-${fixture}`))
  await Promise.all(directories.map((directory) => mkdir(directory, { recursive: true })))
  const recordings: SetRecording[] = directories.map(() => ({ results: [], discarded: [] }))

  // Written the moment a launch is thrown away; the evidence is its result, or the step that timed out.
  const discard = async (set: number, kind: RunResult["kind"], run: number, reason: string, evidence: DiscardEvidence) => {
    const recording = recordings[set]
    const directory = directories[set]

    if (!recording || !directory) throw new Error(`No set ${set + 1}.`)
    const file = `discarded-${kind}-${recording.discarded.length + 1}.json`
    recording.discarded.push({ file, kind, run, reason })
    await writeFile(path.join(directory, file), JSON.stringify({ reason, result: evidence }, null, 2))
    console.log(`${adapter.target} ${fixture} ${kind} ${run} discarded (${reason})`)
  }

  const launchRun = async (set: number, kind: RunResult["kind"], run: number, measure: (log: Log) => Promise<RunResult>) => {
    const label = `${adapter.target} ${fixture} ${kind} ${run} set ${set + 1}`
    let attempts = 0

    const result = await measureWithRetries({
      measure: () => {
        const name = attempts === 0 ? label : `${label} retry ${attempts}`
        attempts += 1
        phase(name)

        return measure((step) => phase(`${name}: ${step}`))
      },
      onDiscard: (reason, evidence) => discard(set, kind, run, reason, evidence),
    })

    recordings[set]?.results.push(result)
    await writeFile(path.join(directories[set] ?? "", `${result.kind}-${result.run}.json`), JSON.stringify(result, null, 2))
    console.log(`${adapter.target} ${fixture} ${result.kind} ${result.run} set ${set + 1}: ${JSON.stringify(result.metrics)}${result.opens.length > 0 ? ` opens ${JSON.stringify(result.opens.map((open) => Math.round(open.openToReadyMs)))}` : ""}`)
  }

  // The first launch of a fixture pays for cold caches the later launches do not; it is kept as evidence, never counted.
  const warmUpLabel = `${adapter.target} ${fixture} warm-up`
  phase(warmUpLabel)

  const warmUp = await timingRun(adapter, fixture, 0, (step) => phase(`${warmUpLabel}: ${step}`)).catch((error) => {
    if (!(error instanceof StepTimeout)) throw error

    return error
  })

  await (warmUp instanceof StepTimeout ? discard(0, "timing", 0, warmUp.message, { timedOut: warmUp.message }) : discard(0, "timing", 0, "warm-up", warmUp))

  for (const { set, run } of interleave(directories.length, input.timingRuns)) await launchRun(set, "timing", run, (log) => timingRun(adapter, fixture, run, log))

  if (Bun.env.PERF_ONLY_TIMING !== "1") {
    for (const { set, run } of interleave(directories.length, input.windowRuns)) await launchRun(set, "window", run, (log) => windowRun(adapter, fixture, run, log))

    for (const { set, run } of interleave(directories.length, 1)) await launchRun(set, "heap", run, (log) => heapRun(adapter, fixture, run, log))
  }

  return recordings
}

// A target's whole recording: one summary-<target>.json per set directory. Machine state is checked once here; each run is
// then judged by its own foreign CPU.
export const recordTarget = async (adapter: Adapter, input: { timingRuns: number; windowRuns: number; directories: readonly string[] }) => {
  const names = selectedFixtures()
  phase(`${adapter.target} waiting for a quiet machine`)
  await quietLoadAverage()
  const context = await readRecordingContext(names)
  const summaries = input.directories.map(() => new Map<FixtureName, SetRecording>())

  for (const fixture of names) {
    const recordings = await runFixture(adapter, fixture, input)
    recordings.forEach((recording, set) => summaries[set]?.set(fixture, recording))
  }

  phase(`${adapter.target} writing summaries`)
  await Promise.all(input.directories.map((directory, set) => writeSummary(directory, adapter.target, context, summaries[set] ?? new Map())))
}
