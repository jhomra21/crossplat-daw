// Redraw-rate measurement: one fixture, one scenario, one CDP trace during steady playback, in a fresh browser process.
// Usage: bun tools/performance/redraw-rates/measure.ts --fixture 30-track|devices --scenario plain|panel|hidden --out <directory> --name <run-name>
//   [--dist <client build directory, default dist/client>] [--seconds 10] [--msgprobe 1]
// Writes <out>/<name>.trace.json, .info.json and .png. Build first with bun run build; run from a quiet machine (load average under 4).
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { withProductionBrowserServer } from "../browser-harness"
import { launch } from "../contract/launch"
import * as drive from "../contract/drive"
import { argumentValue, fixtureNames, fixtures, root } from "../contract/spec"
import { evaluate, traceEnd, traceStart } from "../profile/cdp"

const fixtureName = z.enum(fixtureNames).parse(argumentValue("--fixture", ""))
const scenario = z.enum(["plain", "panel", "hidden"]).parse(argumentValue("--scenario", "plain"))
const outDirectory = path.resolve(argumentValue("--out", ""))
const name = argumentValue("--name", `${fixtureName}-${scenario}`)
const dist = path.resolve(argumentValue("--dist", path.join(root, "dist/client")))
const seconds = z.coerce.number().positive().parse(argumentValue("--seconds", "10"))
const messageProbe = argumentValue("--msgprobe", "0") === "1"
const callbackProbe = argumentValue("--rafprobe", "0") === "1"
const spec = fixtures[fixtureName]
const browser = process.env.AGENT_BROWSER_EXECUTABLE_PATH ?? "/Applications/Helium.app/Contents/MacOS/Helium"
const categories = "toplevel,devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.frame,v8.execute,blink.user_timing,disabled-by-default-v8.cpu_profiler,cc,viz,benchmark"
const countsSchema = z.record(z.string(), z.number())

// Counts AudioWorkletNode messages by type (harness only); read twice to get rates.
const messageCounter = "(()=>{const Native=window.AudioWorkletNode;const counts={};window.__msgCounts=counts;window.AudioWorkletNode=class extends Native{constructor(...a){super(...a);this.port.addEventListener('message',(e)=>{const d=e.data;const t=(d&&d.type)||typeof d;counts[t]=(counts[t]||0)+1})}}})()"
const readCounts = async (cdp: Parameters<typeof evaluate>[0]) => countsSchema.parse(JSON.parse(await evaluate(cdp, "JSON.stringify(window.__msgCounts)")))

// Counts requestAnimationFrame requests and callback runs by requesting call site and callback source (harness only); the page reads it twice for rates.
const rafProbe = "(()=>{const native=window.requestAnimationFrame.bind(window);const counts={};window.__rafCounts=counts;window.requestAnimationFrame=(callback)=>{const site=(new Error().stack||'').split('\\n').slice(2,4).map((line)=>line.trim()).join(' < ');const key=site+' | '+String(callback).slice(0,60).replace(/\\s+/g,' ');counts[key]=counts[key]||{requests:0,runs:0};counts[key].requests++;return native((time)=>{counts[key].runs++;callback(time)})}})()"

const rafCountsSchema = z.record(z.string(), z.object({ requests: z.number(), runs: z.number() }))

// Over 4 s, in per-second rates.
const readRafCounts = async (cdp: Parameters<typeof evaluate>[0]) => {
  const read = async () => rafCountsSchema.parse(JSON.parse(await evaluate(cdp, "JSON.stringify(window.__rafCounts)")))
  const first = await read()

  await Bun.sleep(4000)
  const last = await read()

  return Object.entries(last).map(([site, count]) => ({ site, requestsPerSec: (count.requests - (first[site]?.requests ?? 0)) / 4, runsPerSec: (count.runs - (first[site]?.runs ?? 0)) / 4 })).filter((row) => row.runsPerSec > 0).toSorted((a, b) => b.runsPerSec - a.runsPerSec)
}

const rafCadence = "new Promise((resolve)=>{const t=[];const f=(n)=>{t.push(n);if(n-t[0]<2000)requestAnimationFrame(f);else{const d=t.slice(1).map((x,i)=>x-t[i]).sort((a,b)=>a-b);resolve({frames:t.length,medianDeltaMs:d[d.length>>1],hz:(t.length-1)/((t.at(-1)-t[0])/1000)})}};requestAnimationFrame(f)})"
const domWrites = "new Promise((resolve)=>{const counts=new Map();let total=0;const d=(n)=>{const el=n.nodeType===1?n:n.parentElement;if(!el)return '?';return el.tagName.toLowerCase()+'|'+(el.getAttribute('data-meter-fill')!==null?'device-meter-fill':el.getAttribute('data-gain-reduction-fill')!==null?'gr-fill':el.closest('.track-meter-strip')?'track-meter':el.closest('[data-timeline-ruler]')?'ruler':el.getAttribute('aria-label')||String(el.getAttribute('class')||'').slice(0,40))};const o=new MutationObserver((rs)=>{for(const r of rs){total++;const k=r.type+':'+(r.attributeName??'')+' '+d(r.target);counts.set(k,(counts.get(k)??0)+1)}});o.observe(document.body,{attributes:true,childList:true,subtree:true,characterData:true});setTimeout(()=>{o.disconnect();resolve({seconds:5,total,top:[...counts].sort((a,b)=>b[1]-a[1]).slice(0,25)})},5000)})"
const pageInfo = "({ dpr: devicePixelRatio, w: innerWidth, h: innerHeight, vis: document.visibilityState, shells: [...document.querySelectorAll('.effect-shell')].filter((e)=>e.getClientRects().length>0).map((e)=>e.querySelector('[data-effect-shell-header=true] span')?.textContent?.trim()), canvases: document.querySelectorAll('canvas').length, playhead: document.querySelector('[aria-valuenow]')?.getAttribute('aria-valuetext') })"

await mkdir(outDirectory, { recursive: true })

const runtimeDirectory = await mkdtemp("/tmp/redraw-runtime-")
const runtimePath = path.join(runtimeDirectory, "runtime.js")

await writeFile(runtimePath, "export {}\n")

try {
  await withProductionBrowserServer(dist, runtimePath, async (server) => {
    const rootUrl = server.url.toString()

    const launched = await launch({
      executable: browser,
      args: ["--remote-debugging-port=0", "--no-first-run", "--autoplay-policy=no-user-gesture-required", "--no-default-browser-check", "--window-size=1440,900", "about:blank"],
      env: process.env,
      profilePrefix: "dawredraw-",
      profileArgument: (profile) => `--user-data-dir=${profile}`,
    })

    try {
      const cdp = await launched.attachPage("about:blank")

      await cdp.send("Page.enable")

      if (messageProbe) await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: messageCounter })

      if (callbackProbe) await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: rafProbe })
      await cdp.send("Page.navigate", { url: rootUrl })
      await Bun.sleep(500)
      await drive.importFixture(cdp, { archivePath: spec.archive, tracks: spec.tracks, clips: spec.clips })
      await Bun.sleep(2000)
      await cdp.send("Page.navigate", { url: rootUrl })
      await drive.waitForProjectRow(cdp, spec.projectName)
      await drive.openProjectByName(cdp, spec.projectName)
      await drive.waitForLoadedProject(cdp, spec)

      if (scenario === "panel") {
        await evaluate(cdp, `document.querySelector('button[aria-label^="Select track 1:"]')?.click()`)
        await Bun.sleep(300)
        await evaluate(cdp, `[...document.querySelectorAll('button')].find((b)=>b.textContent?.trim()==='Effects'&&!b.closest('[data-timeline-left-browser]'))?.click()`)
        await drive.waitUntil(cdp, "[...document.querySelectorAll('.effect-shell')].some((e)=>e.getClientRects().length>0)", 20_000)
      }

      if (scenario === "hidden") {
        await evaluate(cdp, "[...document.querySelectorAll('button')].find((b)=>b.textContent?.trim().toUpperCase()==='HIDE')?.click()")
        await Bun.sleep(500)
      }

      await drive.clickPlay(cdp)
      await drive.waitForPlaying(cdp)
      await Bun.sleep(6000)

      const info = await evaluate(cdp, pageInfo)
      const raf = await evaluate(cdp, rafCadence)
      const before = messageProbe ? await readCounts(cdp) : undefined

      if (before) await Bun.sleep(4000)
      const after = before ? await readCounts(cdp) : undefined
      const messageRates = before && after ? Object.fromEntries(Object.entries(after).map(([type, count]) => [type, (count - (before[type] ?? 0)) / 4])) : null
      const rafSites = callbackProbe ? await readRafCounts(cdp) : undefined
      const mutations = await evaluate(cdp, domWrites)
      const events = await traceStart(cdp, categories)
      const wallStart = Date.now()

      await Bun.sleep(seconds * 1000)
      await traceEnd(cdp)
      await writeFile(path.join(outDirectory, `${name}.trace.json`), JSON.stringify({ traceEvents: events, metadata: { fixture: fixtureName, scenario, seconds, wallStart, dist } }))
      await writeFile(path.join(outDirectory, `${name}.info.json`), JSON.stringify({ fixture: fixtureName, scenario, messageRates, rafSites, dist, info, raf, mutations, loadAtStart: (await Bun.$`sysctl -n vm.loadavg`.text()).trim(), events: events.length }, null, 2))
      console.log(JSON.stringify({ name, info, raf, events: events.length }))
      const shot = z.object({ data: z.string() }).parse(await cdp.send("Page.captureScreenshot", { format: "png" }))

      await writeFile(path.join(outDirectory, `${name}.png`), Buffer.from(shot.data, "base64"))
      cdp.close()
    } finally {
      await launched.quit()
    }
  })
} finally {
  await rm(runtimeDirectory, { recursive: true, force: true })
}
