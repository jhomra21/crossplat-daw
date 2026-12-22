// Observers that bracket one gesture: a Chromium trace, a V8 CPU profile, or rendering counters. Each writes its files under
// <root>/<interaction>/ and a small analysis next to them. They slow the page down, so their runs never feed the before/after figures.
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import type { Cdp } from "../../profile/cdp"
import { evaluate } from "../../profile/cdp"
import type { Context } from "../interactions"
import { summarizeCpuProfile } from "./cpu-analysis"
import type { Resolver } from "./source-names"
import { analyzeTrace } from "./trace-analysis"

export type Observer = NonNullable<Context["observe"]>

type ObserverInput = { readonly cdp: () => Cdp; readonly root: string; readonly resolve: Resolver }

const directoryOf = async (root: string, name: string) => {
  const directory = path.join(root, name)

  await mkdir(directory, { recursive: true })

  return directory
}

// Everything the DevTools Performance panel shows: the timeline, frames, compositor, GPU, raster, V8 CPU samples, user timing and input latency.
const traceCategories = [
  "toplevel", "benchmark", "input", "latencyInfo", "latency", "cc", "viz", "gpu", "blink", "blink.user_timing", "v8", "audio", "webaudio",
  "devtools.timeline", "disabled-by-default-devtools.timeline", "disabled-by-default-devtools.timeline.frame", "disabled-by-default-devtools.timeline.stack",
  "disabled-by-default-v8.cpu_profiler", "disabled-by-default-cc.debug.scheduler.frames",
]

export const traceObserver = (input: ObserverInput): Observer => {
  let events: unknown[] = []
  let handlerInstalled = false

  return {
    start: async () => {
      const cdp = input.cdp()

      events = []

      if (!handlerInstalled) {
        handlerInstalled = true
        cdp.on("Tracing.dataCollected", (params) => { events.push(...params.value) })
      }

      await cdp.send("Tracing.start", { traceConfig: { recordMode: "recordAsMuchAsPossible", includedCategories: traceCategories }, transferMode: "ReportEvents" })
    },
    stop: async (name) => {
      const cdp = input.cdp()
      const done = new Promise<void>((resolve) => cdp.on("Tracing.tracingComplete", () => resolve()))

      await cdp.send("Tracing.end")
      await done
      const directory = await directoryOf(input.root, name)

      await Bun.write(path.join(directory, "trace.json.gz"), Bun.gzipSync(JSON.stringify({ traceEvents: events })))
      await writeFile(path.join(directory, "trace-analysis.json"), JSON.stringify(await analyzeTrace(events, input.resolve), null, 1))
      events = []
    },
  }
}

const profileSchema = z.object({
  nodes: z.array(z.object({ id: z.number(), callFrame: z.object({ functionName: z.string(), url: z.string(), lineNumber: z.number(), columnNumber: z.number() }), children: z.array(z.number()).optional() })),
  samples: z.array(z.number()),
  timeDeltas: z.array(z.number()),
  startTime: z.number(),
  endTime: z.number(),
})

export const cpuObserver = (input: ObserverInput): Observer => ({
  start: async () => {
    const cdp = input.cdp()

    await cdp.send("Profiler.enable")
    await cdp.send("Profiler.setSamplingInterval", { interval: 100 })
    await cdp.send("Profiler.start")
  },
  stop: async (name) => {
    const cdp = input.cdp()
    const { profile } = await cdp.send("Profiler.stop")
    const parsed = profileSchema.parse(profile)
    const directory = await directoryOf(input.root, name)

    await Bun.write(path.join(directory, "profile.cpuprofile"), JSON.stringify(profile))
    await writeFile(path.join(directory, "cpu-analysis.json"), JSON.stringify(await summarizeCpuProfile(parsed, input.resolve, 25), null, 1))
    await cdp.send("Profiler.disable")
  },
})

// Counts canvas drawing calls and how many distinct canvases are drawn between two animation frames.
export const canvasCounterScript = `(()=>{
const state={calls:{},frames:[],current:new Set()};
const names=['clearRect','fillRect','drawImage','putImageData','fill','stroke','fillText','strokeText'];
for(const proto of [CanvasRenderingContext2D.prototype,self.OffscreenCanvasRenderingContext2D?.prototype].filter(Boolean)){
  for(const name of names){const original=proto[name];if(!original)continue;proto[name]=function(...args){state.calls[name]=(state.calls[name]||0)+1;state.current.add(this.canvas);return original.apply(this,args)}}
}
const tick=()=>{if(state.current.size){state.frames.push(state.current.size);state.current=new Set()}requestAnimationFrame(tick)};
requestAnimationFrame(tick);
window.__cv={reset(){state.calls={};state.frames=[];state.current=new Set()},read(){return {calls:state.calls,drawFrames:state.frames.length,canvasesPerDrawFrame:state.frames.length?state.frames.reduce((a,b)=>a+b,0)/state.frames.length:0,canvasElements:document.querySelectorAll('canvas').length,domElements:document.getElementsByTagName('*').length}}};
})()`

const metricsSchema = z.object({ metrics: z.array(z.object({ name: z.string(), value: z.number() })) })
const counterSchema = z.object({ documents: z.number(), nodes: z.number(), jsEventListeners: z.number() })
const layerSchema = z.object({ layerId: z.string(), width: z.number(), height: z.number(), drawsContent: z.boolean().optional(), paintCount: z.number().optional() })
const canvasSchema = z.object({ calls: z.record(z.string(), z.number()), drawFrames: z.number(), canvasesPerDrawFrame: z.number(), canvasElements: z.number(), domElements: z.number() })
const requestSchema = z.object({ requestId: z.string(), request: z.object({ url: z.string(), method: z.string() }), type: z.string().optional() })

const readMetrics = async (cdp: Cdp) => Object.fromEntries(metricsSchema.parse(await cdp.send("Performance.getMetrics")).metrics.map((metric) => [metric.name, metric.value]))

// Style, layout and script counters, layers and paint counts, canvas redraws, DOM size and network requests during one gesture.
export const renderObserver = (input: ObserverInput & { readonly dpr: number }): Observer => {
  let before: Record<string, number> = {}
  let firstLayers = new Map<string, number>()
  let lastLayers: z.infer<typeof layerSchema>[] = []
  let maxLayers = 0
  let requests: { url: string; method: string; type: string | undefined }[] = []
  let installed = false

  return {
    start: async () => {
      const cdp = input.cdp()

      if (!installed) {
        installed = true
        await cdp.send("Performance.enable")
        await cdp.send("Network.enable")
        await cdp.send("LayerTree.enable")

        cdp.on("LayerTree.layerTreeDidChange", (params) => {
          const layers = z.array(layerSchema).safeParse(params.layers ?? [])

          if (!layers.success) return
          lastLayers = layers.data
          maxLayers = Math.max(maxLayers, layers.data.length)

          if (firstLayers.size === 0) firstLayers = new Map(layers.data.map((layer) => [layer.layerId, layer.paintCount ?? 0]))
        })

        cdp.on("Network.requestWillBeSent", (params) => {
          const parsed = requestSchema.safeParse(params)

          if (parsed.success) requests.push({ url: parsed.data.request.url, method: parsed.data.request.method, type: parsed.data.type })
        })
      }

      firstLayers = new Map()
      lastLayers = []
      maxLayers = 0
      requests = []
      await evaluate(cdp, "window.__cv.reset()")
      before = await readMetrics(cdp)
    },
    stop: async (name) => {
      const cdp = input.cdp()
      const after = await readMetrics(cdp)
      const delta = (metric: string) => (after[metric] ?? 0) - (before[metric] ?? 0)
      const canvas = canvasSchema.parse(await evaluate(cdp, "window.__cv.read()"))
      const counters = counterSchema.parse(await cdp.send("Memory.getDOMCounters"))
      const repainted = lastLayers.filter((layer) => (layer.paintCount ?? 0) > (firstLayers.get(layer.layerId) ?? layer.paintCount ?? 0))
      const layerPixels = lastLayers.filter((layer) => layer.drawsContent !== false).reduce((total, layer) => total + layer.width * layer.height, 0)
      const directory = await directoryOf(input.root, name)

      await writeFile(path.join(directory, "render.json"), JSON.stringify({
        counters: { layoutCount: delta("LayoutCount"), recalcStyleCount: delta("RecalcStyleCount"), layoutMs: Math.round(delta("LayoutDuration") * 1000), recalcStyleMs: Math.round(delta("RecalcStyleDuration") * 1000), scriptMs: Math.round(delta("ScriptDuration") * 1000), taskMs: Math.round(delta("TaskDuration") * 1000) },
        dom: { nodes: counters.nodes, documents: counters.documents, jsEventListeners: counters.jsEventListeners, domElements: canvas.domElements, canvasElements: canvas.canvasElements },
        layers: { count: lastLayers.length, maxDuringGesture: maxLayers, repaintedLayers: repainted.length, paintCountDelta: lastLayers.reduce((total, layer) => total + Math.max(0, (layer.paintCount ?? 0) - (firstLayers.get(layer.layerId) ?? layer.paintCount ?? 0)), 0), estimatedMb: Math.round(layerPixels * input.dpr ** 2 * 4 / 1024 / 1024 * 10) / 10 },
        canvas: { drawCalls: canvas.calls, drawCallTotal: Object.values(canvas.calls).reduce((total, value) => total + value, 0), framesWithCanvasDraws: canvas.drawFrames, distinctCanvasesPerDrawFrame: Math.round(canvas.canvasesPerDrawFrame * 10) / 10 },
        requests: { count: requests.length, urls: requests.slice(0, 20) },
      }, null, 1))
    },
  }
}
