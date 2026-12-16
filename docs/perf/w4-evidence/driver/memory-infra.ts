#!/usr/bin/env bun
// W4 attribution run: opens a fixture, plays it, then reads a Chromium memory-infra dump of every process, the canvases of the
// page and its composited layers. DevTools is detached for a settle period and a clean footprint is read before any probe attaches.
// Usage: bun docs/perf/w4-evidence/driver/memory-infra.ts --target web|mac --fixture 30-track|devices --out <abs dir> [--settle 30]
//   PERF_BROWSER / PERF_MAC_APP override the executables (same variables as tools/performance/contract).
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { $ } from "bun"
import { z } from "zod"
import { withProductionBrowserServer } from "../../../../tools/performance/browser-harness"
import { connectCdp, evaluate, traceEnd, traceStart, type Cdp } from "../../../../tools/performance/profile/cdp"
import { clickPlay, importFixture, openProjectByName, waitForLoadedProject, waitForPlaying, waitForProjectRow } from "../../../../tools/performance/contract/drive"
import { launch } from "../../../../tools/performance/contract/launch"
import { readTreeFootprints } from "../../../../tools/performance/contract/machine"
import { argumentValue, fixtures, fixtureNames, root } from "../../../../tools/performance/contract/spec"

const target = z.enum(["web", "mac"]).parse(argumentValue("--target", "web"))
const fixture = z.enum(fixtureNames).parse(argumentValue("--fixture", "30-track"))
const out = argumentValue("--out", "")
const settleSeconds = Number(argumentValue("--settle", "30"))
const spec = fixtures[fixture]

if (!path.isAbsolute(out)) throw new Error("--out must be an absolute directory.")

const browser = Bun.env.PERF_BROWSER ?? "/Applications/Helium.app/Contents/MacOS/Helium"
const macApp = Bun.env.PERF_MAC_APP ?? path.join(root, "apps/desktop/out/Crossplat DAW-darwin-arm64/Crossplat DAW.app/Contents/MacOS/Crossplat-DAW")
const log = (step: string) => console.log(`[w4 ${new Date().toISOString()}] ${target}-${fixture}: ${step}`)
const mb = (bytes: number) => Math.round(bytes / 1024 / 1024 * 10) / 10

const hex = z.string().transform((value) => parseInt(value, 16))
const dumpEventSchema = z.object({
  pid: z.number(),
  ph: z.string(),
  args: z.object({
    dumps: z.object({
      process_totals: z.object({ private_footprint_bytes: hex.optional(), resident_set_bytes: hex.optional() }).partial().optional(),
      allocators: z.record(z.string(), z.object({ attrs: z.record(z.string(), z.object({ value: z.string(), units: z.string().optional() })).optional() })).optional(),
    }),
  }).optional(),
})

// size or effective_size of one allocator dump, in bytes (the dump stores hex strings).
const allocatorBytes = (attrs: Record<string, { value: string; units?: string }> | undefined) => {
  const size = attrs?.size ?? attrs?.effective_size

  return size && size.units !== "objects" ? parseInt(size.value, 16) : 0
}

// Keeps the allocator rows the findings use: two levels of every allocator, tile memory per owning layer, canvases, and any row of 1 MB or more.
const keepRow = (name: string, bytes: number) => bytes >= 1024 * 1024 || (bytes >= 64 * 1024 && (name.split("/").length <= 2 || name.startsWith("canvas/")))

// deterministic: true makes the renderer collect garbage before it measures, so the first dump runs without it.
const memoryDump = async (browserCdp: Cdp, deterministic: boolean) => {
  const events = await traceStart(browserCdp, "-*,disabled-by-default-memory-infra")
  await browserCdp.send("Tracing.requestMemoryDump", { deterministic, levelOfDetail: "detailed" })
  await traceEnd(browserCdp)

  return events.filter((event) => event.ph === "v").map((event) => dumpEventSchema.parse(event)).flatMap((event) => {
    const dumps = event.args?.dumps

    if (!dumps) return []

    const allocators = Object.fromEntries(Object.entries(dumps.allocators ?? {}).map(([name, value]) => [name, allocatorBytes(value.attrs)]).filter(([name, bytes]) => keepRow(String(name), Number(bytes))))

    return [{ pid: event.pid, privateFootprintBytes: dumps.process_totals?.private_footprint_bytes ?? null, residentBytes: dumps.process_totals?.resident_set_bytes ?? null, allocators }]
  })
}

const layerSchema = z.object({ layerId: z.string(), width: z.number(), height: z.number(), drawsContent: z.boolean(), backendNodeId: z.number().optional(), parentLayerId: z.string().optional(), invisible: z.boolean().optional() })

// The first layer tree the page reports after LayerTree.enable, with the compositing reasons and owner element of every layer.
const layerTree = async (page: Cdp) => {
  const layers = new Promise<z.infer<typeof layerSchema>[]>((resolve) => {
    page.on("LayerTree.layerTreeDidChange", (params) => { if (params.layers) resolve(z.array(layerSchema).parse(params.layers)) })
  })

  await page.send("DOM.enable")
  await page.send("LayerTree.enable")
  const tree = await Promise.race([layers, Bun.sleep(10_000).then(() => [])])

  const described = await Promise.all(tree.map(async (layer) => {
    const reasons = z.object({ compositingReasonIds: z.array(z.string()).optional(), compositingReasons: z.array(z.string()).optional() }).parse(await page.send("LayerTree.compositingReasons", { layerId: layer.layerId }).catch(() => ({})))
    const node = layer.backendNodeId === undefined ? undefined : await page.send("DOM.describeNode", { backendNodeId: layer.backendNodeId }).catch(() => undefined)
    const attributes: string[] = node?.node?.attributes ?? []
    const attribute = (name: string) => (attributes.includes(name) ? attributes[attributes.indexOf(name) + 1] : "") ?? ""

    return { ...layer, reasons: reasons.compositingReasonIds ?? reasons.compositingReasons ?? [], element: node ? `${String(node.node.nodeName).toLowerCase()}|${(attribute("aria-label") || attribute("title") || attribute("data-testid") || attribute("class")).slice(0, 60)}` : null }
  }))

  await page.send("LayerTree.disable")

  return described
}

const canvasInventory = (page: Cdp) => evaluate(page, `(() => {
  const clipsOf = (element) => { let rect = { left: 0, top: 0, right: innerWidth, bottom: innerHeight }
    for (let node = element.parentElement; node; node = node.parentElement) { const style = getComputedStyle(node)
      if (style.overflowX !== 'visible' || style.overflowY !== 'visible') { const r = node.getBoundingClientRect(); rect = { left: Math.max(rect.left, r.left), top: Math.max(rect.top, r.top), right: Math.min(rect.right, r.right), bottom: Math.min(rect.bottom, r.bottom) } } }
    return rect }
  const canvases = [...document.querySelectorAll('canvas')].map((canvas) => { const r = canvas.getBoundingClientRect(); const c = clipsOf(canvas)
    const visibleW = Math.max(0, Math.min(r.right, c.right) - Math.max(r.left, c.left)); const visibleH = Math.max(0, Math.min(r.bottom, c.bottom) - Math.max(r.top, c.top))
    const owner = canvas.closest('[title$=" Clip"]') ? 'clip-waveform' : canvas.closest('[role="dialog"]') ? 'dialog' : canvas.closest('[data-timeline-left-browser]') ? 'left-browser' : (canvas.closest('[aria-label],[data-testid],[class]')?.getAttribute('aria-label') || canvas.parentElement?.className || '').toString().slice(0, 60)
    return { owner, width: canvas.width, height: canvas.height, cssWidth: Math.round(r.width), cssHeight: Math.round(r.height), bytes: canvas.width * canvas.height * 4, visibleFraction: r.width * r.height === 0 ? 0 : Math.round(visibleW * visibleH / (r.width * r.height) * 1000) / 1000, display: getComputedStyle(canvas).display } })
  return { devicePixelRatio, innerWidth, innerHeight, visibilityState: document.visibilityState, canvases } })()`)

// Elements that can own a composited layer: out of flow, large, or carrying will-change, a transform or an animation.
const promoterInventory = (page: Cdp) => evaluate(page, `(() => {
  const animated = new Set(document.getAnimations().map((animation) => animation.effect?.target).filter(Boolean))
  const rows = [...document.querySelectorAll('body *')].flatMap((element) => { const style = getComputedStyle(element); const r = element.getBoundingClientRect()
    const area = r.width * r.height; const outOfFlow = ['fixed', 'sticky', 'absolute'].includes(style.position)
    const promoted = style.willChange !== 'auto' || style.transform !== 'none' || animated.has(element) || style.backdropFilter !== 'none' || style.filter !== 'none'
    if (!((outOfFlow && area >= 100000) || promoted)) return []
    const visible = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0))
    return [{ tag: element.tagName.toLowerCase(), cls: String(element.getAttribute('class') ?? '').slice(0, 90), label: (element.getAttribute('aria-label') ?? element.getAttribute('data-testid') ?? '').slice(0, 40), position: style.position, willChange: style.willChange, transform: style.transform === 'none' ? 'none' : 'set', animated: animated.has(element), opacity: style.opacity, visibility: style.visibility, backdrop: style.backdropFilter !== 'none', width: Math.round(r.width), height: Math.round(r.height), visibleFraction: area === 0 ? 0 : Math.round(visible / area * 1000) / 1000 }] })
  return { animations: document.getAnimations().length, iframes: document.querySelectorAll('iframe').length, promoters: rows.sort((a, b) => b.width * b.height - a.width * a.height).slice(0, 60) } })()`)

const promoterSchema = z.object({ animations: z.number(), iframes: z.number(), promoters: z.array(z.object({ tag: z.string(), cls: z.string(), label: z.string(), position: z.string(), willChange: z.string(), transform: z.string(), animated: z.boolean(), opacity: z.string(), visibility: z.string(), backdrop: z.boolean(), width: z.number(), height: z.number(), visibleFraction: z.number() })) })

const canvasSchema = z.object({ owner: z.string(), width: z.number(), height: z.number(), cssWidth: z.number(), cssHeight: z.number(), bytes: z.number(), visibleFraction: z.number(), display: z.string() })
const inventorySchema = z.object({ devicePixelRatio: z.number(), innerWidth: z.number(), innerHeight: z.number(), visibilityState: z.string(), canvases: z.array(canvasSchema) })

// Upper-bound A/B probes that change only what the page shows, never product code. Each applies, lets the compositor settle,
// takes a dump without GC and reverts. "hide-offscreen-canvases" is what a visible-only clip canvas change would remove.
const probes: { name: string; apply: string; revert: string }[] = [
  { name: "hide-offscreen-canvases", apply: "(() => { for (const canvas of document.querySelectorAll('canvas')) { const r = canvas.getBoundingClientRect(); if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) { canvas.dataset.w4 = canvas.style.display; canvas.style.display = 'none' } } })()", revert: "document.querySelectorAll('canvas[data-w4]').forEach((canvas) => { canvas.style.display = canvas.dataset.w4 ?? ''; delete canvas.dataset.w4 })" },
  { name: "hide-all-canvases", apply: "(() => { const style = document.createElement('style'); style.id = 'w4-probe'; style.textContent = 'canvas { display: none !important }'; document.head.append(style) })()", revert: "document.getElementById('w4-probe')?.remove()" },
  { name: "hide-clip-title-bars", apply: "(() => { const style = document.createElement('style'); style.id = 'w4-probe'; style.textContent = '[data-clip-title-bar] { display: none !important }'; document.head.append(style) })()", revert: "document.getElementById('w4-probe')?.remove()" },
  { name: "hide-bottom-panel", apply: "(() => { const style = document.createElement('style'); style.id = 'w4-probe'; style.textContent = '.fixed.bottom-0.z-50 { display: none !important }'; document.head.append(style) })()", revert: "document.getElementById('w4-probe')?.remove()" },
]

const probeRows = ["cc/tile_memory", "canvas", "cc/resource_memory", "gpu/shared_images", "iosurface", "gpu/viz_buffer_queue", "skia"]

// Every probe is bracketed by baselines: tile memory drifts while the project plays, so a probe is read against its neighbours.
const runProbes = async (page: Cdp, browserCdp: Cdp, launched: Awaited<ReturnType<typeof launch>>) => {
  const results: { probe: string; footprints: Awaited<ReturnType<typeof readTreeFootprints>>; rows: Record<string, number> }[] = []

  const measure = async (name: string) => {
    log(`probe ${name}`)
    const dump = await memoryDump(browserCdp, false)
    const rows = Object.fromEntries(dump.flatMap((event) => Object.entries(event.allocators).filter(([row]) => probeRows.includes(row)).map(([row, bytes]) => [`${event.pid}|${row}`, bytes])))
    results.push({ probe: name, footprints: await readTreeFootprints(launched.pid), rows })
  }

  for (const probe of probes) {
    await measure("baseline")
    await evaluate(page, probe.apply)
    await Bun.sleep(6000)
    await measure(probe.name)
    await evaluate(page, probe.revert)
    await Bun.sleep(6000)
  }

  // Device pixel ratio 1 shows how every pixel-proportional row scales with the backing store.
  await measure("baseline")
  await page.send("Emulation.setDeviceMetricsOverride", { width: 0, height: 0, deviceScaleFactor: 1, mobile: false })
  await Bun.sleep(6000)
  await measure("dpr-1")
  await page.send("Emulation.clearDeviceMetricsOverride")
  await Bun.sleep(6000)
  await measure("baseline")

  return results
}

const browserWebSocket = async (profile: string) => {
  const [port, pathLine] = (await readFile(path.join(profile, "DevToolsActivePort"), "utf8")).split("\n")

  return `ws://127.0.0.1:${port}${pathLine}`
}

const footprintText = async (pid: number) => (await $`footprint -p ${pid}`.nothrow().quiet().text()).split("\n").slice(0, 40).join("\n")

const record = async (launched: Awaited<ReturnType<typeof launch>>, urlPrefix: string) => {
  log("settle with DevTools detached")
  await Bun.sleep(settleSeconds * 1000)
  const cleanFootprints = await readTreeFootprints(launched.pid)
  log(`clean footprint total ${mb(cleanFootprints.reduce((total, entry) => total + entry.footprintMb * 1024 ** 2, 0))} MB`)
  const footprints = Object.fromEntries(await Promise.all(cleanFootprints.filter((entry) => entry.type === "gpu-process" || entry.type === "renderer").map(async (entry) => [String(entry.pid), await footprintText(entry.pid)])))

  // Footprint after each probe, to see which one moves memory.
  const steps: { step: string; footprints: Awaited<ReturnType<typeof readTreeFootprints>> }[] = []
  const mark = async (step: string) => { steps.push({ step, footprints: await readTreeFootprints(launched.pid) }) }
  const page = await launched.attachPage(urlPrefix)
  const browserCdp = await connectCdp(await browserWebSocket(launched.profile))
  await mark("attached")
  log("canvas inventory")
  const inventory = inventorySchema.parse(await canvasInventory(page))
  const promoters = promoterSchema.parse(await promoterInventory(page))
  const frames = await page.send("Page.getFrameTree")
  await mark("canvas inventory")
  log("layer tree")
  const layers = await layerTree(page)
  await mark("layer tree")
  log("memory dump without GC")
  const dumps = await memoryDump(browserCdp, false)
  await mark("dump without GC")
  log("memory dump with GC")
  const dumpsAfterGc = await memoryDump(browserCdp, true)
  await mark("dump with GC")
  const probeResults = await runProbes(page, browserCdp, launched)
  const stillPlaying = await evaluate(page, "document.querySelector(\"button[aria-label='Pause']\") !== null")
  page.close()
  browserCdp.close()

  return { fixture, target, settleSeconds, stillPlaying, cleanFootprints, steps, footprints, inventory, promoters, frameCount: JSON.stringify(frames).split('"frame":').length - 1, layers, dumps, dumpsAfterGc, probeResults }
}

const runWeb = async () => {
  const runtimeDirectory = await mkdtemp("/tmp/w4-runtime-")
  const runtimePath = path.join(runtimeDirectory, "runtime.js")
  await writeFile(runtimePath, "export {}\n")

  try {
    return await withProductionBrowserServer(path.join(root, "dist/client"), runtimePath, async (server) => {
      const rootUrl = server.url.toString()
      const launched = await launch({ executable: browser, args: ["--remote-debugging-port=0", "--no-first-run", "--autoplay-policy=no-user-gesture-required", "--no-default-browser-check", "--window-size=1440,900", "about:blank"], env: process.env, profilePrefix: "w4-web-", profileArgument: (profile) => `--user-data-dir=${profile}` })

      try {
        return await open(launched, rootUrl, rootUrl, "about:blank")
      } finally {
        await launched.quit()
      }
    })
  } finally {
    await rm(runtimeDirectory, { recursive: true, force: true })
  }
}

const open = async (launched: Awaited<ReturnType<typeof launch>>, rootUrl: string, urlPrefix: string, attachPrefix: string) => {
  log("import fixture")
  const cdp = await launched.attachPage(attachPrefix)
  await cdp.send("Page.enable")

  if (target === "web") await cdp.send("Page.navigate", { url: rootUrl })
  await Bun.sleep(500)
  await importFixture(cdp, { archivePath: spec.archive, tracks: spec.tracks, clips: spec.clips })
  await Bun.sleep(2000)
  await cdp.send("Page.navigate", { url: rootUrl })
  await waitForProjectRow(cdp, spec.projectName)
  log("open project")
  await openProjectByName(cdp, spec.projectName)
  await waitForLoadedProject(cdp, spec)
  log("play")
  await clickPlay(cdp)
  await waitForPlaying(cdp)
  cdp.close()

  return record(launched, urlPrefix)
}

const runMac = async () => {
  const launched = await launch({ executable: macApp, args: ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"], env: { ...process.env }, profilePrefix: "w4-mac-", profileArgument: (profile) => `--user-data-dir=${profile}` })

  try {
    return await open(launched, "daw://app/", "daw://app/", "daw://app/")
  } finally {
    await launched.quit()
  }
}

const result = target === "web" ? await runWeb() : await runMac()
await writeFile(path.join(out, `${target}-${fixture}.json`), JSON.stringify(result))
log(`wrote ${path.join(out, `${target}-${fixture}.json`)}`)
