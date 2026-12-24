#!/usr/bin/env bun
// Does memory left after closing a project grow with each use? One browser session on the user-case project: open, play, stop, close,
// many times. After each close: the process tree footprint, the memory-infra allocators per process, the JS heap after a forced
// GC, and the audio, worker and canvas objects still alive. At the end holders are released one at a time (the DevTools console entries, then
// the --release expression, for a build that exposes what it releases) and a simulated critical memory pressure shows what a purge gives back.
// Usage: bun tools/performance/interactions/deep/close-cycles.ts --dist <client build directory> --out <absolute directory> [--cycles 8] [--release <expression>]
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { z } from "zod"
import { withProductionBrowserServer } from "../../browser-harness"
import { loadedProjectExpression, waitUntil } from "../../contract/drive"
import { argumentValue } from "../../contract/spec"
import { runCommand } from "../../contract/timeout"
import { connectCdp, evaluate, heapSnapshotToFile, memoryDumpSummary, type Cdp } from "../../profile/cdp"
import { click } from "../input"
import { pause, seekToStart } from "../interactions"
import { buttonCenter } from "../page-scripts"
import { readTreeMemory } from "../process-tree"
import { assertDiskSpace, defaultBrowser, forcedHeapMb, openSession, type Session } from "../session"
import { userCaseFixture } from "../../user-case/fixture"
import { compareClasses, loadHeap, summarizeHeap } from "./heap-analysis"

const dist = argumentValue("--dist", "")
const out = argumentValue("--out", "")
const release = argumentValue("--release", "")
const cycles = z.coerce.number().int().positive().parse(argumentValue("--cycles", "8"))

if (dist === "" || !path.isAbsolute(out)) throw new Error("--dist <dir> and an absolute --out <directory> are required.")

const settleMs = 12_000
const playMs = 8000
const liveTypes = ["AudioContext", "OfflineAudioContext", "AudioWorkletNode", "Worker", "HTMLCanvasElement", "OffscreenCanvas", "ImageBitmap", "AudioBuffer", "AudioData", "WebAssembly.Memory", "ArrayBuffer", "MessagePort"]

const remoteSchema = z.object({ result: z.object({ objectId: z.string() }) })
const queriedSchema = z.object({ objects: z.object({ objectId: z.string() }) })
const describedSchema = z.object({ result: z.object({ value: z.object({ count: z.number(), bytes: z.number(), states: z.array(z.string()), connected: z.number() }) }) })
const countersSchema = z.object({ documents: z.number(), nodes: z.number(), jsEventListeners: z.number() })
const targetsSchema = z.object({ targetInfos: z.array(z.object({ type: z.string(), url: z.string() })) })

// queryObjects collects garbage first, so what it returns is held by something. The handles are released, or they would hold it too.
const liveObjects = async (cdp: Cdp) => {
  const counts: Record<string, z.infer<typeof describedSchema>["result"]["value"]> = {}

  for (const type of liveTypes) {
    const prototype = remoteSchema.parse(await cdp.send("Runtime.evaluate", { expression: `${type}.prototype`, objectGroup: "live" })).result
    const { objects } = queriedSchema.parse(await cdp.send("Runtime.queryObjects", { prototypeObjectId: prototype.objectId, objectGroup: "live" }))

    const reply = await cdp.send("Runtime.callFunctionOn", {
      objectId: objects.objectId,
      returnByValue: true,
      functionDeclaration: `function () {
        let bytes = 0, connected = 0; const states = [];
        for (const item of this) {
          // A query also returns prototype objects of subclasses, whose getters refuse them.
          if (Object.hasOwn(item, 'constructor')) continue;
          if (item instanceof ArrayBuffer) bytes += item.byteLength;
          else if (typeof AudioBuffer === 'function' && item instanceof AudioBuffer) bytes += item.length * item.numberOfChannels * 4;
          else if (item instanceof WebAssembly.Memory) bytes += item.buffer.byteLength;
          else if (item instanceof HTMLCanvasElement) { bytes += item.width * item.height * 4; if (item.isConnected) connected += 1; }
          if (typeof item.state === 'string') states.push(item.state);
        }
        return { count: this.length, bytes, states, connected };
      }`,
    })

    const described = describedSchema.safeParse(reply)

    if (!described.success) throw new Error(`Counting live ${type} failed: ${JSON.stringify(reply).slice(0, 600)}`)
    counts[type] = described.data.result.value
  }

  await cdp.send("Runtime.releaseObjectGroup", { objectGroup: "live" })

  return counts
}

const processes = async (pid: number) => {
  const tree = await readTreeMemory(pid)

  const described = []

  for (const entry of tree.processes) {
    const command = (await runCommand("ps", ["ps", "-o", "command=", "-p", String(entry.pid)], { timeoutMs: 10_000 })).text
    const subtype = /--utility-sub-type=(\S+)/.exec(command)?.[1]

    described.push({ pid: entry.pid, type: subtype ? `${entry.type}:${subtype}` : entry.type, mb: Math.round(entry.footprintMb * 10) / 10 })
  }

  return { totalMb: Math.round(tree.totalMb * 10) / 10, processes: described }
}

const run = async (session: Session) => {
  await assertDiskSpace()
  const [port, browserPath] = (await readFile(path.join(session.profile, "DevToolsActivePort"), "utf8")).split("\n")
  const browser = await connectCdp(`ws://127.0.0.1:${port}${browserPath}`)
  const projectUrl = z.string().parse(await evaluate(session.cdp(), "location.href"))
  const records: Awaited<ReturnType<typeof measure>>[] = []

  const route = async (url: string) => { await evaluate(session.cdp(), `(()=>{history.pushState({},'',${JSON.stringify(url)});dispatchEvent(new PopStateEvent('popstate'));return true})()`) }

  const measure = async (label: string, snapshot: boolean) => {
    session.detach()
    await Bun.sleep(settleMs)
    const settled = await processes(session.pid)
    const cdp = await session.attach()
    const heapMb = await forcedHeapMb(cdp)
    const live = await liveObjects(cdp)
    const dom = countersSchema.parse(await cdp.send("Memory.getDOMCounters"))
    const targets = targetsSchema.parse(await browser.send("Target.getTargets")).targetInfos.filter((target) => target.type !== "browser").map((target) => `${target.type} ${target.url.split("/").at(-1)}`)
    const allocators = await memoryDumpSummary(browser)

    session.detach()
    await Bun.sleep(5000)
    const afterGc = await processes(session.pid)
    const reattached = await session.attach()

    // Taken after both footprint readings, so its own buffers are in neither.
    if (snapshot) await heapSnapshotToFile(reattached, path.join(out, `${label}.heapsnapshot`))

    return { label, settled, afterGc, heapMb: Math.round(heapMb * 10) / 10, dom, live, targets, allocators }
  }

  const record = async (label: string, snapshot: boolean) => {
    const measured = await measure(label, snapshot)
    const { settled, afterGc, heapMb, live } = measured

    records.push(measured)
    await writeFile(path.join(out, "cycles.json"), JSON.stringify({ dist, records }, null, 1))
    console.log(`${label.padEnd(10)} footprint ${settled.totalMb} MB (after GC ${afterGc.totalMb}), heap ${heapMb.toFixed(1)} MB, ${settled.processes.map((entry) => `${entry.type} ${entry.mb}`).join(", ")}, contexts ${live["AudioContext"]?.states.join("/") || "0"}, worklet nodes ${live["AudioWorkletNode"]?.count}, workers ${live["Worker"]?.count}, canvases ${live["HTMLCanvasElement"]?.count}, audio buffers ${live["AudioBuffer"]?.count}`)
  }

  const close = async () => {
    await route("/about")
    await waitUntil(session.cdp(), "document.querySelector('[aria-label=\"Playhead position\"]') === null", 15_000)
  }

  try {
    await close()
    await record("closed-0", true)

    for (let cycle = 1; cycle <= cycles; cycle += 1) {
      const cdp = session.cdp()

      await route(projectUrl)
      await waitUntil(cdp, loadedProjectExpression(userCaseFixture), 120_000)
      await Bun.sleep(3000)
      await pause(cdp)
      await seekToStart(cdp)
      await click(cdp, z.object({ x: z.number(), y: z.number() }).parse(await evaluate(cdp, buttonCenter("Play"))))
      await Bun.sleep(playMs)
      await pause(cdp)
      await close()
      await record(`closed-${cycle}`, cycle === 1 || cycle === cycles)
    }

    await session.cdp().send("Runtime.discardConsoleEntries")
    await record("no-console", false)

    if (release !== "") {
      await evaluate(session.cdp(), release)
      await record("released", true)
    }

    await session.cdp().send("Memory.simulatePressureNotification", { level: "critical" })
    await record("purged", false)
  } finally {
    browser.close()
  }

  const first = summarizeHeap(await loadHeap(path.join(out, "closed-1.heapsnapshot")), [])
  const last = summarizeHeap(await loadHeap(path.join(out, `closed-${cycles}.heapsnapshot`)), [])
  const growth = compareClasses(first, last, 25)
  // What holds the growing classes, and the audio and canvas objects that outlive a close.
  const retained = summarizeHeap(await loadHeap(path.join(out, `closed-${cycles}.heapsnapshot`)), ["AudioContext", "AudioWorkletNode", "HTMLCanvasElement", ...growth.filter((entry) => entry.mbDelta > 0.05).map((entry) => entry.name)])

  await writeFile(path.join(out, "heap-growth.json"), JSON.stringify({ totalBytes: { first: first.totalBytes, last: last.totalBytes }, growth, retainers: Object.fromEntries(retained.retainers) }, null, 1))
}

await mkdir(out, { recursive: true })

const runtimeDirectory = await mkdtemp(path.join(tmpdir(), "perf-cycles-runtime-"))
const runtimePath = path.join(runtimeDirectory, "runtime.js")

await writeFile(runtimePath, "export {}\n")

try {
  await withProductionBrowserServer(path.resolve(dist), runtimePath, async (server) => {
    const session = await openSession({ browser: Bun.env.PERF_BROWSER ?? defaultBrowser, rootUrl: server.url.toString(), fixture: userCaseFixture, expectHz: undefined })

    try {
      await run(session)
    } finally {
      await session.quit()
    }
  })
} finally {
  await rm(runtimeDirectory, { recursive: true, force: true })
}
