// W9 attribution driver (throwaway, not committed). bun /tmp/w9/run.ts --name X [--patch] [--fixture 30-track|devices] [--after-js "<js run after play starts>"] [--before-js "<js after load, before play>"] [--seconds 60]
import { mkdir, writeFile, readFile } from "node:fs/promises"
import path from "node:path"
const W = "/Users/juan/.t3/worktrees/daw-browser-convex/t3-267d1cb2-3914d050eeb7eec6"
const { evaluate, connectCdp, traceStart, traceEnd } = await import(W + "/tools/performance/profile/cdp.ts")
const { launch } = await import(W + "/tools/performance/contract/launch.ts")
const { importFixture, openProjectByName, waitForProjectRow, waitForLoadedProject, clickPlay, waitForPlaying } = await import(W + "/tools/performance/contract/drive.ts")
const { fixtures } = await import(W + "/tools/performance/contract/spec.ts")
const { readTreeFootprints } = await import(W + "/tools/performance/contract/machine.ts")
const { runCommand } = await import(W + "/tools/performance/contract/timeout.ts")
const arg = (n: string, d = "") => { const i = Bun.argv.indexOf(n); return i < 0 ? d : (Bun.argv[i + 1] ?? d) }
const name = arg("--name"), patch = Bun.argv.includes("--patch"), fixture = arg("--fixture", "30-track") as "30-track" | "devices"
const fromFile = async (v: string) => v.startsWith("@") ? await Bun.file(v.slice(1)).text() : v
const afterJs = await fromFile(arg("--after-js")), beforeJs = await fromFile(arg("--before-js")), seconds = Number(arg("--seconds", "60"))
const outDir = "/tmp/w9/out/" + name
await mkdir(outDir, { recursive: true })
const spec = fixtures[fixture]
const client = arg("--dist", W + "/dist/client")
const index = await Bun.file(client + "/index.html").text()
const appModulePattern = /<script type="module"[^>]+src="[^"]+"[^>]*><\/script>/
const scanCode = Bun.argv.includes("--scan") ? "if (this.w9 && !this.w9s && globalThis.__w9 && globalThis.__w9.frames > 1440000 && this.host.memory) { this.w9s = true; const u = new Uint32Array(this.host.memory.buffer); let nz = 0, last = 0; for (let p = 0; p < u.length; p += 4096) { for (let k = p; k < p + 4096; k += 1) if (u[k] !== 0) { nz += 1; last = p; break } } globalThis.__w9.scanBefore = globalThis.__w9scanBefore; globalThis.__w9.scan = { nonzeroPages16k: nz, nonzeroMB: nz * 16 / 1024, lastNonzeroMB: last * 4 / 1048576 } } " : ""
const processorPatch = (s: string) => s
  .replace("this.port.onmessage = (event) => this.host.handleMessage(", "this.port.onmessage = (event) => event.data && event.data.w9probe ? (this.w9 = event.ports[0], this.w9n = 0) : this.host.handleMessage(")
  .replace("process(inputs, outputs) {", "process(inputs, outputs) { " + scanCode + "if (this.w9 && (this.w9n = (this.w9n + 1) % 375) === 0) { const g = globalThis.__w9 ?? {}; this.w9.postMessage({ ...g, t: currentTime, wasmMemoryBytes: this.host.memory ? this.host.memory.buffer.byteLength : 0, assets: this.host.assets ? this.host.assets.size : -1 }) }")
const pageHook = `(()=>{const N=window.AudioWorkletNode;window.__w9stats=[];class P extends N{constructor(c,n,o){super(c,n,o);if(n==='daw-portable-audio-core-processor-v2'){const ch=new MessageChannel();ch.port1.onmessage=(e)=>{window.__w9last=e.data;window.__w9stats.push(e.data)};this.port.postMessage({w9probe:true},[ch.port2])}}};window.AudioWorkletNode=P})()`
const workletPatch = (s: string) => s
  .replace("registerAsset(message) {", "registerAsset(message) { " + (Bun.argv.includes("--scan") ? "try { if (!globalThis.__w9scanBefore && this.memory) { const u = new Uint32Array(this.memory.buffer); let nz = 0; for (let p = 0; p < u.length; p += 4096) { for (let k = p; k < p + 4096; k += 1) if (u[k] !== 0) { nz += 1; break } } globalThis.__w9scanBefore = { nonzeroMB: nz * 16 / 1024 } } } catch {} " : "") + "try { const g = globalThis.__w9 ??= { wholeBytes: 0, wholeCalls: 0, pageBytes: 0, pageCalls: 0, frames: 0 }; g.wholeCalls++; if (Array.isArray(message.planes)) for (const p of message.planes) g.wholeBytes += p.byteLength } catch {}")
  .replace("writeAssetPage(message) {", "writeAssetPage(message) { try { const g = globalThis.__w9 ??= { wholeBytes: 0, wholeCalls: 0, pageBytes: 0, pageCalls: 0, frames: 0 }; g.pageCalls++; for (const k of Object.keys(message)) { const v = message[k]; if (v && v.byteLength !== undefined) g.pageBytes += v.byteLength; if (Array.isArray(v)) for (const p of v) if (p && p.byteLength !== undefined) g.pageBytes += p.byteLength } } catch {}")
  .replace("process(inputs, outputs, contextFrame = this.framesProcessed) {", "process(inputs, outputs, contextFrame = this.framesProcessed) { try { const g = globalThis.__w9 ??= { wholeBytes: 0, wholeCalls: 0, pageBytes: 0, pageCalls: 0, frames: 0 }; g.frames += 128; if (g.frames % 96000 === 0) console.log('W9WORKLET ' + JSON.stringify({ ...g, wasmMemoryBytes: this.memory ? this.memory.buffer.byteLength : 0, assets: this.assets ? this.assets.size : -1 })) } catch {}")
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  const url = new URL(request.url)
  if (url.pathname === "/perf-runtime.js") return new Response("export {}\n", { headers: { "content-type": "text/javascript" } })
  if (url.pathname === "/api/convex-auth/token") return new Response('{"token":null}', { status: 401, headers: { "content-type": "application/json" } })
  if (url.pathname === "/api/auth/get-session") return new Response("null", { headers: { "content-type": "application/json" } })
  if (url.pathname.startsWith("/api/")) return new Response("Not found", { status: 404 })
  if (url.pathname === "/sw.js") return new Response("/* no-op */", { headers: { "content-type": "application/javascript" } })
  if (url.pathname === "/") return new Response(index.replace(appModulePattern, (s) => '<script type="module" src="/perf-runtime.js"></script>' + s), { headers: { "content-type": "text/html" } })
  const file = path.resolve(client, "." + decodeURIComponent(url.pathname))
  if (!file.startsWith(client) || !(await Bun.file(file).exists())) return new Response("Not found", { status: 404 })
  if (patch && url.pathname === "/audio-worklets/daw-portable-audio-core-processor-v2.js") return new Response(processorPatch(await Bun.file(file).text()), { headers: { "content-type": "text/javascript" } })
  if (patch && url.pathname === "/audio-worklets/daw-portable-audio-core-host-v2.js") return new Response(workletPatch(await Bun.file(file).text()), { headers: { "content-type": "text/javascript" } })
  return new Response(Bun.file(file))
} })
const rootUrl = server.url.toString()
const launched = await launch({ executable: "/Applications/Helium.app/Contents/MacOS/Helium", args: ["--remote-debugging-port=0", "--no-first-run", "--autoplay-policy=no-user-gesture-required", "--no-default-browser-check", "--window-size=1440,900", "about:blank"], env: process.env, profilePrefix: "dawperf-w9-", profileArgument: (p: string) => "--user-data-dir=" + p })
console.log("helium pid", launched.pid, "profile", launched.profile)
const worklet: string[] = []
const run = async () => {
  const cdp = await launched.attachPage("about:blank")
  await cdp.send("Page.enable"); await cdp.send("Runtime.enable")
  if (patch) await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: pageHook })
  cdp.on("Runtime.consoleAPICalled", (p: any) => { const t = (p.args ?? []).map((a: any) => a.value ?? "").join(" "); if (t.startsWith("W9WORKLET")) worklet.push(Date.now() + " " + t) })
  cdp.on("Runtime.exceptionThrown", (p: any) => console.log("EXC", JSON.stringify(p.exceptionDetails).slice(0, 400)))
  cdp.on("Log.entryAdded", (p: any) => console.log("LOG", p.entry.level, p.entry.text.slice(0, 200), p.entry.url ?? ""))
  await cdp.send("Log.enable")
  await cdp.send("Page.navigate", { url: rootUrl }); await Bun.sleep(500)
  if (Bun.argv.includes("--empty")) { const t0 = performance.now(); while (!(await evaluate(cdp, "new URL(location.href).searchParams.get('projectId') !== null && document.querySelector('[data-timeline-ruler=\"1\"]') !== null && !!document.querySelector(\"button[aria-label='Play']\")"))) { if (performance.now() - t0 > 60000) throw new Error("no editor"); await evaluate(cdp, "[...document.querySelectorAll('button')].find((e)=>e.textContent?.trim()==='New project')?.click()"); await Bun.sleep(500) } } else {
  try { await importFixture(cdp, { archivePath: spec.archive, tracks: spec.tracks, clips: spec.clips }) } catch (e) { console.log("IMPORT FAIL", String(e).slice(0,200), JSON.stringify(await evaluate(cdp, "({url:location.href,tracks:document.querySelectorAll('[aria-label^=\"Select track \"]').length,clips:document.querySelectorAll('[title$=\" Clip\"]').length,text:document.body.innerText.slice(0,400)})")), worklet.slice(-3)); throw e }
  await Bun.sleep(2000)
  await cdp.send("Page.navigate", { url: rootUrl })
  await waitForProjectRow(cdp, spec.projectName)
  await openProjectByName(cdp, spec.projectName)
  await waitForLoadedProject(cdp, spec)
  }
  await Bun.sleep(1000)
  const portFile = (await readFile(launched.profile + "/DevToolsActivePort", "utf8")).split("\n")
  const version: any = await (await fetch("http://127.0.0.1:" + portFile[0] + "/json/version")).json()
  const browser = await connectCdp(version.webSocketDebuggerUrl)
  const rendererPid = async () => {
    const info: any = await browser.send("SystemInfo.getProcessInfo")
    return info.processInfo
  }
  const snap = async (label: string) => {
    const result: any = { label, at: new Date().toISOString() }
    const tree = await readTreeFootprints(launched.pid)
    result.footprints = tree
    const events = await traceStart(browser, "-*,disabled-by-default-memory-infra")
    await browser.send("Tracing.requestMemoryDump", { deterministic: true, levelOfDetail: "detailed" })
    await traceEnd(browser)
    const renderers = tree.filter((p: any) => p.type === "renderer")
    result.dumps = events.filter((e: any) => e.ph === "v").map((e: any) => ({ pid: e.pid, privateFootprintBytes: e.args?.dumps?.process_totals?.private_footprint_bytes === undefined ? null : parseInt(e.args.dumps.process_totals.private_footprint_bytes, 16), allocators: Object.fromEntries(Object.entries(e.args?.dumps?.allocators ?? {}).filter(([n]: any) => !n.startsWith("shared_memory/") && !n.startsWith("global/") && !n.startsWith("leveldatabase/") && !n.startsWith("sqlite/") && !n.startsWith("tracing/")).map(([n, v]: any) => [n, parseInt(v.attrs?.size?.value ?? v.attrs?.effective_size?.value ?? "0", 16)]).filter(([, s]: any) => s > 100_000)) }))
    const rpid = result.dumps.find((d: any) => d.allocators["canvas"] !== undefined)?.pid
    result.rendererPid = rpid
    if (rpid) {
      result.vmmap = (await runCommand("vmmap", ["vmmap", "--summary", String(rpid)], { timeoutMs: 60_000 })).text
      await writeFile(outDir + "/" + label + ".vmmap-v.txt", (await runCommand("vmmap", ["vmmap", "-v", "-wide", String(rpid)], { timeoutMs: 90_000 })).text)
      result.footprintFull = (await runCommand("footprint", ["footprint", String(rpid)], { timeoutMs: 60_000 })).text
    }
    const gpu = tree.find((p: any) => p.type === "gpu-process")
    if (gpu) result.gpuFootprintFull = (await runCommand("footprint", ["footprint", String(gpu.pid)], { timeoutMs: 60_000 })).text
    if (patch) result.worklet = await evaluate(cdp, "window.__w9last ?? null")
    result.targets = ((await browser.send("Target.getTargets")).targetInfos ?? []).map((t: any) => [t.type, t.url.slice(0, 60)])
    result.dom = await cdp.send("Memory.getDOMCounters")
    result.perf = await cdp.send("Performance.getMetrics")
    result.page = await evaluate(cdp, "(()=>{const cs=[...document.querySelectorAll('canvas')];return {canvases:cs.length,canvasBytes:cs.reduce((s,c)=>s+c.width*c.height*4,0),canvasMax:cs.map(c=>c.width+'x'+c.height).slice(0,0),elements:document.getElementsByTagName('*').length,animations:document.getAnimations().length,dpr:devicePixelRatio,ctxs:(window.__dawPerfContexts||[]).length}})()")
    result.canvasSizes = await evaluate(cdp, "Object.entries([...document.querySelectorAll('canvas')].reduce((m,c)=>{const k=c.width+'x'+c.height;m[k]=(m[k]||0)+1;return m},{})).sort((a,b)=>b[1]-a[1]).slice(0,12)")
    await writeFile(outDir + "/" + label + ".json", JSON.stringify(result, null, 1))
    console.log(label, "renderer MB", renderers.find((p: any) => p.pid === rpid)?.footprintMb.toFixed(1), "gpu MB", gpu?.footprintMb.toFixed(1), "pid", rpid)
    return result
  }
  await cdp.send("Memory.getDOMCounters"); await cdp.send("Performance.enable")
  await Bun.sleep(Number(arg("--settle", "5")) * 1000)
  if (beforeJs) console.log("before-js ->", JSON.stringify(await evaluate(cdp, beforeJs)))
  await snap("open")
  if (!Bun.argv.includes("--no-play")) { await clickPlay(cdp); await waitForPlaying(cdp) }
  if (afterJs) { await Bun.sleep(1500); console.log("after-js ->", JSON.stringify(await evaluate(cdp, afterJs))) }
  await writeFile(outDir + "/endprobe-start.json", JSON.stringify(await evaluate(cdp, await Bun.file("/tmp/w9/end-probe.js").text())))
  const series: any[] = []
  const pauseAt = Number(arg("--pause-at", "0"))
  for (let t = 10; t <= seconds; t += 10) { await Bun.sleep(10_000); if (pauseAt && t === pauseAt) { await snap("live"); await evaluate(cdp, "document.querySelector(\"button[aria-label='Pause']\")?.click()") } const tree = await readTreeFootprints(launched.pid); series.push({ t, renderers: tree.filter((p: any) => p.type === "renderer").map((p: any) => [p.pid, Math.round(p.footprintMb)]), gpu: Math.round(tree.find((p: any) => p.type === "gpu-process")?.footprintMb ?? 0) }) }
  await writeFile(outDir + "/series.json", JSON.stringify(series))
  const playing = await snap("playing")
  await writeFile(outDir + "/endprobe.json", JSON.stringify(await evaluate(cdp, await Bun.file("/tmp/w9/end-probe.js").text())))
  // layers
  const layers: any[] = []
  cdp.on("LayerTree.layerTreeDidChange", (p: any) => { if (p.layers) layers.splice(0, layers.length, ...p.layers) })
  await cdp.send("LayerTree.enable"); await Bun.sleep(1500)
  await writeFile(outDir + "/layers.json", JSON.stringify({ count: layers.length, sample: layers.slice(0, 60).map((l: any) => ({ w: l.width, h: l.height, drawsContent: l.drawsContent })), pixels: layers.reduce((s: number, l: any) => s + l.width * l.height, 0) }, null, 1))
  console.log("series", JSON.stringify(series.map((x: any) => [x.t, x.renderers.map((r: any) => r[1]).join("/"), x.gpu])))
  console.log("layers", layers.length, "pixels", layers.reduce((s: number, l: any) => s + l.width * l.height, 0))
  await writeFile(outDir + "/worklet-log.txt", JSON.stringify(await evaluate(cdp, "window.__w9stats ?? []")))
  console.log("worklet log lines", worklet.length, worklet.at(-1) ?? "")
  cdp.close(); browser.close()
}
try { await run() } finally { await launched.quit(); server.stop(true) }
