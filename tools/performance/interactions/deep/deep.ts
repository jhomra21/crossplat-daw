#!/usr/bin/env bun
// Deep profile of one build in Helium through CDP, one phase per fresh browser (tracing and profiling slow the app, so these runs never feed the before/after figures).
// Usage: bun tools/performance/interactions/deep/deep.ts --dist <unminified client build with source maps> --build <name> --out <absolute directory>
//   [--phases load,render,cpu,trace,memory] [--scale 1] [--load-dist <the shipped, minified build, for the load phase>]
// Build the profiled app with: VITE_CONVEX_URL=https://fixture.convex.cloud NODE_ENV=production bunx vite build --minify false --sourcemap --outDir <dir>
// Writes <out>/<build>/<interaction>/{trace.json.gz,trace-analysis.json,profile.cpuprofile,cpu-analysis.json,render.json} and <out>/<build>/_load, _memory.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { withProductionBrowserServer } from "../../browser-harness"
import { argumentValue } from "../../contract/spec"
import { runPass, type Context } from "../interactions"
import { assertDiskSpace, defaultBrowser, openSession } from "../session"
import { runLoadSession } from "./load-session"
import { runMemorySession } from "./memory-session"
import { canvasCounterScript, cpuObserver, renderObserver, traceObserver, type Observer } from "./observers"
import { makeResolver } from "./source-names"

const dist = path.resolve(argumentValue("--dist", ""))
const build = argumentValue("--build", "")
const out = argumentValue("--out", "")
const scale = Number(argumentValue("--scale", "1"))
const phases = argumentValue("--phases", "load,render,cpu,trace,memory").split(",")
const browser = Bun.env.PERF_BROWSER ?? Bun.env.AGENT_BROWSER_EXECUTABLE_PATH ?? defaultBrowser

if (!path.isAbsolute(out) || build === "" || dist === "") throw new Error("--dist, --build and --out (absolute) are required.")

const root = path.join(out, build)

await mkdir(root, { recursive: true })

const resolve = makeResolver(path.join(dist, "assets"))

const loadDist = path.resolve(argumentValue("--load-dist", dist))

const withServer = async <T>(work: (rootUrl: string) => Promise<T>, served = dist) => {
  const directory = await mkdtemp(path.join(tmpdir(), "perf-deep-runtime-"))
  const runtime = path.join(directory, "runtime.js")

  await writeFile(runtime, "export {}\n")

  try {
    return await withProductionBrowserServer(served, runtime, (server) => work(server.url.toString()))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

// One warm-up pass, then one observed pass over every interaction.
const observedPass = (name: string, makeObserver: (session: Awaited<ReturnType<typeof openSession>>) => Observer, extraInstallScript?: string) => withServer(async (rootUrl) => {
  await assertDiskSpace()
  const session = await openSession({ browser, rootUrl, fixture: "30-track", expectHz: undefined, extraInstallScript })

  try {
    const context = (observe?: Observer): Context => ({ cdp: session.cdp(), budgetMs: session.screen.budgetMs, scale, trace: false, shot: async () => undefined, observe })

    await runPass(context())
    await runPass(context(makeObserver(session)))
    console.log(`[${name}] done`)
  } finally {
    await session.quit()
  }
})

if (phases.includes("load")) {
  await withServer((rootUrl) => runLoadSession({ rootUrl, browser, directory: root }), loadDist)
  console.log("[load] done")
}

if (phases.includes("render")) await observedPass("render", (session) => renderObserver({ cdp: session.cdp, root, resolve, dpr: session.screen.dpr }), canvasCounterScript)

if (phases.includes("cpu")) await observedPass("cpu", (session) => cpuObserver({ cdp: session.cdp, root, resolve }))

if (phases.includes("trace")) await observedPass("trace", (session) => traceObserver({ cdp: session.cdp, root, resolve }))

if (phases.includes("memory")) {
  await withServer((rootUrl) => runMemorySession({ rootUrl, browser, directory: path.join(root, "_memory"), resolve }))
  console.log("[memory] done")
}
