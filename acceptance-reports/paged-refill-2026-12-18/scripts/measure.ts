// Redraw-rate measurement: one fixture, one scenario, one 10 s CDP trace during steady playback. Not part of the repo.
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import path from "node:path"
const R = "/Users/juan/.t3/worktrees/daw-browser-convex/t3-cbfdd115-a3b57436413bc806/"
const { evaluate, traceStart, traceEnd } = await import(R + "tools/performance/profile/cdp")
const { withProductionBrowserServer } = await import(R + "tools/performance/browser-harness")
const { launch } = await import(R + "tools/performance/contract/launch")
const drive = await import(R + "tools/performance/contract/drive")
const { fixtures } = await import(R + "tools/performance/contract/spec")

const arg = (name: string, fallback = "") => { const i = Bun.argv.indexOf(name); return i === -1 ? fallback : (Bun.argv[i + 1] ?? fallback) }
const fixtureName = arg("--fixture") as "30-track" | "devices"
const scenario = arg("--scenario", "plain")
const dist = arg("--dist", R + "dist/client")
const out = arg("--out")
const wiggle = arg("--wiggle", "none")
const seconds = Number(arg("--seconds", "10"))
const spec = fixtures[fixtureName]
const browser = "/Applications/Helium.app/Contents/MacOS/Helium"
const categories = "toplevel,devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.frame,v8.execute,blink.user_timing,disabled-by-default-v8.cpu_profiler,cc,viz,benchmark"
const sleep = (ms: number) => Bun.sleep(ms)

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
      if (arg("--msgprobe") === "1") await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "(()=>{const Native=window.AudioWorkletNode;const counts={};window.__msgCounts=counts;window.AudioWorkletNode=class extends Native{constructor(...a){super(...a);this.port.addEventListener('message',(e)=>{const d=e.data;const t=(d&&d.type)||typeof d;counts[t]=(counts[t]||0)+1});}}})()" })
      await cdp.send("Page.navigate", { url: rootUrl })
      await sleep(500)
      await drive.importFixture(cdp, { archivePath: spec.archive, tracks: spec.tracks, clips: spec.clips })
      await sleep(2000)
      await cdp.send("Page.navigate", { url: rootUrl })
      await drive.waitForProjectRow(cdp, spec.projectName)
      await drive.openProjectByName(cdp, spec.projectName)
      await drive.waitForLoadedProject(cdp, spec)

      if (scenario === "panel") {
        await evaluate(cdp, `document.querySelector('button[aria-label^="Select track 1:"]')?.click()`)
        await sleep(300)
        await evaluate(cdp, `[...document.querySelectorAll('button')].find((b)=>b.textContent?.trim()==='Effects'&&!b.closest('[data-timeline-left-browser]'))?.click()`)
        await drive.waitUntil(cdp, `[...document.querySelectorAll('.effect-shell')].some((e)=>e.getClientRects().length>0)`, 20_000)
      }

      if (scenario === "hidden") {
        await evaluate(cdp, `[...document.querySelectorAll('button')].find((b)=>b.textContent?.trim().toUpperCase()==='HIDE')?.click()`)
        await sleep(500)
      }

      await drive.clickPlay(cdp)
      await drive.waitForPlaying(cdp)
      await sleep(6000)

      const info = await evaluate(cdp, `({ dpr: devicePixelRatio, w: innerWidth, h: innerHeight, vis: document.visibilityState, shells: [...document.querySelectorAll('.effect-shell')].filter((e)=>e.getClientRects().length>0).map((e)=>e.querySelector('[data-effect-shell-header=true] span')?.textContent?.trim()), canvases: document.querySelectorAll('canvas').length, playhead: document.querySelector('[aria-valuenow]')?.getAttribute('aria-valuetext') })`)
      // Display refresh: rAF cadence over 2 s with nothing else attached.
      const raf = await evaluate(cdp, `new Promise((resolve)=>{const t=[];const f=(n)=>{t.push(n);if(n-t[0]<2000)requestAnimationFrame(f);else{const d=t.slice(1).map((x,i)=>x-t[i]).sort((a,b)=>a-b);resolve({frames:t.length,medianDeltaMs:d[d.length>>1],hz:(t.length-1)/((t.at(-1)-t[0])/1000)})}};requestAnimationFrame(f)})`)
      // Probe (harness only): what the analyser reads return while playing, over 3 s, then restored.
      const analyserProbe = await evaluate(cdp, `new Promise((resolve)=>{const proto=AnalyserNode.prototype;const orig=proto.getFloatFrequencyData;let calls=0,finite=0,bins=0,fft=new Set();proto.getFloatFrequencyData=function(a){orig.call(this,a);calls++;bins=a.length;fft.add(this.fftSize);let any=false;for(let i=0;i<a.length;i++){if(a[i]>-200){any=true;break}}if(any)finite++};setTimeout(()=>{proto.getFloatFrequencyData=orig;resolve({seconds:3,callsPerSec:calls/3,callsWithSignalPerSec:finite/3,bins,fftSizes:[...fft]})},3000)})`)
      const msgA = arg("--msgprobe") === "1" ? await evaluate(cdp, "JSON.stringify(window.__msgCounts)") : null
      if (msgA) await sleep(4000)
      const messageRates = msgA ? Object.fromEntries(Object.entries(JSON.parse(await evaluate(cdp, "JSON.stringify(window.__msgCounts)"))).map(([k, v]: [string, any]) => [k, (v - (JSON.parse(msgA)[k] ?? 0)) / 4])) : null
      // DOM writes per second by element while playing (separate window from the trace).
      const mutations = await evaluate(cdp, `new Promise((resolve)=>{const counts=new Map();let total=0;const d=(n)=>{const el=n.nodeType===1?n:n.parentElement;if(!el)return '?';return el.tagName.toLowerCase()+'|'+(el.getAttribute('data-meter-fill')!==null?'device-meter-fill':el.getAttribute('data-gain-reduction-fill')!==null?'gr-fill':el.closest('.track-meter-strip')?'track-meter':el.closest('[data-timeline-ruler]')?'ruler':el.getAttribute('aria-label')||String(el.getAttribute('class')||'').slice(0,40))};const o=new MutationObserver((rs)=>{for(const r of rs){total++;const k=r.type+':'+(r.attributeName??'')+' '+d(r.target);counts.set(k,(counts.get(k)??0)+1)}});o.observe(document.body,{attributes:true,childList:true,subtree:true,characterData:true});setTimeout(()=>{o.disconnect();resolve({seconds:5,total,top:[...counts].sort((a,b)=>b[1]-a[1]).slice(0,25)})},5000)})`)

      // Synthetic meter motion (not product code): writes the bars' transforms at 30 Hz, either the same value every tick (control) or a new one.
      if (wiggle !== "none") {
        const found = await evaluate(cdp, `(()=>{const bars=[...document.querySelectorAll(${JSON.stringify(arg("--wiggleSel","all")==="track"?".track-meter-strip .origin-bottom":arg("--wiggleSel","all")==="device"?"[data-meter-fill]":".track-meter-strip .origin-bottom, [data-meter-fill]")})];window.__wiggle={bars:bars.length};let last=0;const moving=${wiggle==='moving'};let k=0;const f=(n)=>{if(n-last>=${arg("--wiggleHz","30")==="120"?0:33.3}){last=n;k++;for(let i=0;i<bars.length;i++){const v=moving?(0.2+0.6*Math.abs(Math.sin((k+i*7)/9))).toFixed(3):'0.500';bars[i].style.transform='scaleY('+v+')'}}requestAnimationFrame(f)};requestAnimationFrame(f);return bars.length})()`)
        console.log("wiggle bars", found)
      }

      const events = await traceStart(cdp, categories)
      const wallStart = Date.now()
      await sleep(seconds * 1000)
      await traceEnd(cdp)
      await writeFile(`${out}.trace.json`, JSON.stringify({ traceEvents: events, metadata: { fixture: fixtureName, scenario, seconds, wallStart, dist } }))
      await writeFile(`${out}.info.json`, JSON.stringify({ fixture: fixtureName, scenario, wiggle, wiggleSel: arg("--wiggleSel", "all"), wiggleHz: arg("--wiggleHz", "30"), analyserProbe, messageRates, dist, info, raf, mutations, loadAtStart: (await Bun.$`sysctl -n vm.loadavg`.text()).trim(), events: events.length }, null, 2))
      console.log(JSON.stringify({ info, raf, events: events.length }))
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" })
      await writeFile(`${out}.png`, Buffer.from(shot.data, "base64"))
      cdp.close()
    } finally {
      await launched.quit()
    }
  })
} finally {
  await rm(runtimeDirectory, { recursive: true, force: true })
}
