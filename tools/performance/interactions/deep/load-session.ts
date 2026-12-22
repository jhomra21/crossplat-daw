// Loading: every network request of a cold first load and of a warm reload (count, wire and decoded size, cache and service worker hits,
// timing), JS and CSS coverage, and FCP, LCP and the time until the editor is usable. Requests to the cloud backend fail in a local build.
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { evaluate, type Cdp } from "../../profile/cdp"
import * as drive from "../../contract/drive"
import { fixtures } from "../../contract/spec"
import { openSession } from "../session"

type Request = { id: string; url: string; type: string; method: string; load: number; startS: number; endS: number | null; status: number | null; mime: string; protocol: string; wireBytes: number; decodedBytes: number; fromCache: boolean; fromServiceWorker: boolean; failed: string | null; initiator: string }

const sent = z.object({ requestId: z.string(), timestamp: z.number(), type: z.string().optional(), request: z.object({ url: z.string(), method: z.string() }), initiator: z.object({ type: z.string() }) })
const received = z.object({ requestId: z.string(), response: z.object({ status: z.number(), mimeType: z.string(), protocol: z.string().optional(), fromDiskCache: z.boolean().optional(), fromServiceWorker: z.boolean().optional() }) })
const data = z.object({ requestId: z.string(), dataLength: z.number() })
const finished = z.object({ requestId: z.string(), timestamp: z.number(), encodedDataLength: z.number() })
const failed = z.object({ requestId: z.string(), errorText: z.string() })
const coverageSchema = z.object({ result: z.array(z.object({ url: z.string(), functions: z.array(z.object({ ranges: z.array(z.object({ startOffset: z.number(), endOffset: z.number(), count: z.number() })) })) })) })
const cssUsageSchema = z.object({ ruleUsage: z.array(z.object({ styleSheetId: z.string(), startOffset: z.number(), endOffset: z.number(), used: z.boolean() })) })
const timingSchema = z.object({ fcp: z.number().nullable(), lcp: z.number().nullable(), longTaskMs: z.number(), editorReadyMs: z.number() })

const unionLength = (ranges: readonly { startOffset: number; endOffset: number }[]) => {
  let total = 0
  let end = -1

  for (const range of ranges.toSorted((a, b) => a.startOffset - b.startOffset)) {
    if (range.endOffset <= end) continue
    total += range.endOffset - Math.max(range.startOffset, end)
    end = range.endOffset
  }

  return total
}

const collectRequests = (cdp: Cdp) => {
  const requests = new Map<string, Request>()
  let load = 0
  let epoch = 0

  cdp.on("Page.frameNavigated", (params) => { if (!params.frame.parentId) { load += 1; epoch = 0 } })

  cdp.on("Network.requestWillBeSent", (params) => {
    const parsed = sent.parse(params)

    if (epoch === 0) epoch = parsed.timestamp
    requests.set(parsed.requestId, { id: parsed.requestId, url: parsed.request.url, type: parsed.type ?? "Other", method: parsed.request.method, load, startS: parsed.timestamp - epoch, endS: null, status: null, mime: "", protocol: "", wireBytes: 0, decodedBytes: 0, fromCache: false, fromServiceWorker: false, failed: null, initiator: parsed.initiator.type })
  })

  cdp.on("Network.responseReceived", (params) => {
    const parsed = received.parse(params)
    const entry = requests.get(parsed.requestId)

    if (entry) Object.assign(entry, { status: parsed.response.status, mime: parsed.response.mimeType, protocol: parsed.response.protocol ?? "", fromCache: parsed.response.fromDiskCache ?? false, fromServiceWorker: parsed.response.fromServiceWorker ?? false })
  })

  cdp.on("Network.dataReceived", (params) => {
    const parsed = data.parse(params)
    const entry = requests.get(parsed.requestId)

    if (entry) entry.decodedBytes += parsed.dataLength
  })

  cdp.on("Network.loadingFinished", (params) => {
    const parsed = finished.parse(params)
    const entry = requests.get(parsed.requestId)

    if (entry) Object.assign(entry, { endS: parsed.timestamp - (epoch || parsed.timestamp), wireBytes: parsed.encodedDataLength })
  })

  cdp.on("Network.loadingFailed", (params) => {
    const parsed = failed.parse(params)
    const entry = requests.get(parsed.requestId)

    if (entry) entry.failed = parsed.errorText
  })

  return requests
}

const summarize = (list: readonly Request[]) => {
  const ok = list.filter((request) => !request.failed)
  const byType = Object.groupBy(ok, (request) => request.type)
  const repeated = Object.entries(Object.groupBy(list, (request) => request.url)).filter(([, group]) => (group?.length ?? 0) > 1).map(([url, group]) => ({ url, times: group?.length ?? 0 }))

  return {
    requests: list.length,
    failed: list.flatMap((request) => request.failed ? [{ url: request.url, error: request.failed }] : []),
    wireMb: Math.round(ok.reduce((total, request) => total + request.wireBytes, 0) / 1024 / 1024 * 100) / 100,
    decodedMb: Math.round(ok.reduce((total, request) => total + request.decodedBytes, 0) / 1024 / 1024 * 100) / 100,
    servedFromCache: ok.filter((request) => request.fromCache).length,
    servedByServiceWorker: ok.filter((request) => request.fromServiceWorker).length,
    byType: Object.fromEntries(Object.entries(byType).map(([type, group]) => [type, { count: group?.length ?? 0, wireMb: Math.round((group ?? []).reduce((total, request) => total + request.wireBytes, 0) / 1024 / 1024 * 100) / 100 }])),
    repeatedUrls: repeated.slice(0, 15),
    largest: ok.toSorted((a, b) => b.decodedBytes - a.decodedBytes).slice(0, 12).map((request) => ({ url: request.url.replace(/^https?:\/\/[^/]+/, ""), type: request.type, wireKb: Math.round(request.wireBytes / 1024), decodedKb: Math.round(request.decodedBytes / 1024), fromCache: request.fromCache, viaSW: request.fromServiceWorker, startMs: Math.round(request.startS * 1000), endMs: request.endS === null ? null : Math.round(request.endS * 1000) })),
    waterfall: list.toSorted((a, b) => a.startS - b.startS).slice(0, 40).map((request) => `${String(Math.round(request.startS * 1000)).padStart(6)} → ${request.endS === null ? "   ?  " : String(Math.round(request.endS * 1000)).padStart(6)} ms ${request.type.padEnd(10)} ${request.status ?? "-"} ${request.url.replace(/^https?:\/\/[^/]+/, "").slice(0, 70)}`),
  }
}

export const runLoadSession = async (input: { rootUrl: string; browser: string; directory: string }) => {
  let requests: Map<string, Request> | undefined
  const spec = fixtures["30-track"]

  const session = await openSession({
    browser: input.browser, rootUrl: input.rootUrl, fixture: "30-track", expectHz: undefined,
    beforeNavigate: async (cdp) => {
      await cdp.send("Network.enable")
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: false })
      requests = collectRequests(cdp)
    },
  })

  try {
    const cdp = session.cdp()
    const all = [...(requests?.values() ?? [])]
    const cold = all.filter((request) => request.load === 1)

    await cdp.send("Profiler.enable")
    await cdp.send("Profiler.startPreciseCoverage", { callCount: false, detailed: false })
    await cdp.send("DOM.enable")
    await cdp.send("CSS.enable")
    const sheets = new Map<string, string>()

    cdp.on("CSS.styleSheetAdded", (params) => { sheets.set(params.header.styleSheetId, params.header.sourceURL) })
    await cdp.send("CSS.startRuleUsageTracking")
    requests?.clear()

    await cdp.send("Page.navigate", { url: input.rootUrl })
    await drive.waitForProjectRow(cdp, spec.projectName)
    await drive.openProjectByName(cdp, spec.projectName)
    await drive.waitForLoadedProject(cdp, spec)

    const timing = timingSchema.parse(await evaluate(cdp, `new Promise((resolve)=>{
      let long=0;try{new PerformanceObserver((l)=>{for(const e of l.getEntries())long+=e.duration}).observe({type:'longtask',buffered:true})}catch{}
      let lcp=null;try{new PerformanceObserver((l)=>{lcp=l.getEntries().at(-1).startTime}).observe({type:'largest-contentful-paint',buffered:true})}catch{}
      const done=()=>setTimeout(()=>resolve({fcp:performance.getEntriesByName('first-contentful-paint')[0]?.startTime??null,lcp,longTaskMs:long,editorReadyMs:performance.now()}),1500);
      if(document.querySelector('[aria-label="Playhead position"]'))done();else new MutationObserver((m,o)=>{if(document.querySelector('[aria-label="Playhead position"]')){o.disconnect();done()}}).observe(document.body,{childList:true,subtree:true});
    })`))

    const warm = [...(requests?.values() ?? [])]
    const coverage = coverageSchema.parse(await cdp.send("Profiler.takePreciseCoverage"))
    const cssUsage = cssUsageSchema.parse(await cdp.send("CSS.stopRuleUsageTracking"))
    const decoded = new Map(warm.map((request) => [request.url, request.decodedBytes]))

    const scripts = coverage.result.filter((script) => script.url.startsWith("http")).map((script) => {
      const unused = unionLength(script.functions.flatMap((entry) => entry.ranges.filter((range) => range.count === 0)))
      const size = decoded.get(script.url) ?? 0

      return { url: script.url.replace(/^https?:\/\/[^/]+/, ""), sizeKb: Math.round(size / 1024), unusedKb: Math.round(unused / 1024) }
    })

    const cssBytes = new Map<string, { used: number; unused: number }>()

    for (const rule of cssUsage.ruleUsage) {
      const entry = cssBytes.get(rule.styleSheetId) ?? { used: 0, unused: 0 }

      entry[rule.used ? "used" : "unused"] += rule.endOffset - rule.startOffset
      cssBytes.set(rule.styleSheetId, entry)
    }

    const result = {
      note: "Local build: requests to the cloud backend (Convex, auth) fail or are absent, so only the app's own assets are measured.",
      cold: summarize(cold),
      warmReloadWithProject: { timing, ...summarize(warm) },
      jsCoverage: { totalKb: scripts.reduce((total, script) => total + script.sizeKb, 0), unusedKb: scripts.reduce((total, script) => total + script.unusedKb, 0), worst: scripts.toSorted((a, b) => b.unusedKb - a.unusedKb).slice(0, 12) },
      cssCoverage: [...cssBytes].map(([id, bytes]) => ({ sheet: (sheets.get(id) ?? id).replace(/^https?:\/\/[^/]+/, ""), usedKb: Math.round(bytes.used / 1024), unusedKb: Math.round(bytes.unused / 1024) })).toSorted((a, b) => b.unusedKb - a.unusedKb).slice(0, 8),
    }

    await writeFile(path.join(input.directory, "load.json"), JSON.stringify(result, null, 1))

    return result
  } finally {
    await session.quit()
  }
}
