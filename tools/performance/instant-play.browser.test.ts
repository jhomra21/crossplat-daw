import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { z } from "zod"
import { evaluate, type Cdp } from "./profile/cdp"
import { withProductionBrowserServer } from "./browser-harness"
import { importFixture, waitForLoadedProject, waitForProjectRow, waitUntil } from "./contract/drive"
import { launch } from "./contract/launch"
import { fixtures } from "./contract/spec"

// A loaded project plays at once: from the Play press to the first audible output frame, with no main-thread long task around it.
// Needs fixtures/30-track-v2.dawproject (bun run perf:30-track:fixture) and a production build with a Convex URL (VITE_CONVEX_URL=<url> bun run build;
// without it the app renders "Something went wrong" and no New project button ever appears):
// AGENT_BROWSER_EXECUTABLE_PATH=/Applications/Helium.app/Contents/MacOS/Helium bun test tools/performance/instant-play.browser.test.ts
// INSTANT_PLAY_RUNS=<n> repeats the scenario in fresh browser processes; INSTANT_PLAY_ARTIFACT=<file> names the numbers file.
const browser = Bun.env.AGENT_BROWSER_EXECUTABLE_PATH ?? "/Applications/Helium.app/Contents/MacOS/Helium"
const fixture = fixtures["30-track"]
const runs = Number(Bun.env.INSTANT_PLAY_RUNS ?? 1)
const artifactPath = Bun.env.INSTANT_PLAY_ARTIFACT ?? path.join(os.tmpdir(), "instant-play.json")
const audibleThreshold = 1e-4
const longTaskMs = 50
// With the session prepared at load, press to the first audible frame measured 11.6 to 21.5 ms over 15 plays on this Mac (load average near 20): the
// floor is the animation-frame sampling of the analyser plus the transport message. Before, the first press took 233 to 918 ms. 60 ms is about three
// times the slowest run and well under the fastest unfixed one.

const firstPlayBudgetMs = 60
const watchedMs = 2000

// Runs from the first byte of the page. The output is tapped with an analyser on every context's destination, so what is measured is what
// the engine sends to the speakers; the press time is the click event itself.
const instrument = `(()=>{
globalThis.__dawBenchmarkMarks=true
const stats={pressAt:null,audibleAt:null,longTasks:[],peak:0}
const peaks=[]
window.__instantPlay=stats
new PerformanceObserver((list)=>{for(const entry of list.getEntries())stats.longTasks.push({start:entry.startTime,duration:entry.duration})}).observe({type:'longtask',buffered:true})
const arm=()=>{stats.pressAt=null;stats.audibleAt=null;stats.longTasks=[]}
window.__instantPlayArm=arm
addEventListener('click',(event)=>{if(stats.pressAt===null&&event.target instanceof Element&&event.target.closest('button[aria-label=Play]'))stats.pressAt=performance.now()},true)
addEventListener('keydown',(event)=>{if(stats.pressAt===null&&event.code==='Space')stats.pressAt=performance.now()},true)
const connect=AudioNode.prototype.connect
AudioNode.prototype.connect=function(target,...rest){
const result=connect.call(this,target,...rest)
if(target instanceof AudioDestinationNode){
const analyser=this.context.createAnalyser();analyser.fftSize=1024;connect.call(this,analyser);const data=new Float32Array(analyser.fftSize)
const slot=peaks.push(0)-1
const read=()=>{analyser.getFloatTimeDomainData(data);let peak=0;for(const v of data)peak=Math.max(peak,Math.abs(v))
peaks[slot]=peak;stats.peak=Math.max(...peaks)
if(peak>${audibleThreshold}&&stats.pressAt!==null&&stats.audibleAt===null)stats.audibleAt=performance.now()
requestAnimationFrame(read)}
read()}
return result}
})()`

const resultSchema = z.object({ pressAt: z.number().nullable(), audibleAt: z.number().nullable(), longTasks: z.array(z.object({ start: z.number(), duration: z.number() })), peak: z.number() })

const mouse = (cdp: Cdp, type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
  cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 })

const centerOf = async (cdp: Cdp, selector: string) => z.object({ x: z.number(), y: z.number() }).parse(await evaluate(cdp, `(()=>{const box=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:box.left+box.width/2,y:box.top+box.height/2}})()`))

// A real pointer press, so the page has the user activation a person's click gives it.
const clickAt = async (cdp: Cdp, x: number, y: number) => {
  await mouse(cdp, "mouseMoved", x, y)
  await mouse(cdp, "mousePressed", x, y)
  await mouse(cdp, "mouseReleased", x, y)
}

const clickSelector = async (cdp: Cdp, selector: string) => { const { x, y } = await centerOf(cdp, selector); await clickAt(cdp, x, y) }

const silent = `window.__instantPlay.peak===0`

// Presses Play, waits for the first audible frame and the watched window, and returns the press-to-sound time and the long tasks since the press.
const playOnce = async (cdp: Cdp) => {
  await evaluate(cdp, "window.__instantPlayArm()")
  await clickSelector(cdp, "button[aria-label='Play']")
  await waitUntil(cdp, "window.__instantPlay.audibleAt!==null", 20_000)
  await Bun.sleep(watchedMs)
  const result = resultSchema.parse(await evaluate(cdp, "({pressAt:window.__instantPlay.pressAt,audibleAt:window.__instantPlay.audibleAt,longTasks:window.__instantPlay.longTasks,peak:window.__instantPlay.peak})"))
  const pressAt = result.pressAt ?? 0

  return {
    firstSoundMs: (result.audibleAt ?? Number.NaN) - pressAt,
    longTasks: result.longTasks.filter((task) => task.start + task.duration >= pressAt && task.start - pressAt <= watchedMs).map((task) => ({ afterPressMs: Math.round(task.start - pressAt), durationMs: Math.round(task.duration) })),
  }
}

const stop = async (cdp: Cdp) => {
  await clickSelector(cdp, "button[aria-label='Stop']")
  await waitUntil(cdp, "document.querySelector(\"button[aria-label='Play']\") !== null", 10_000)
  await waitUntil(cdp, silent, 10_000)
  await Bun.sleep(500)
}

const scenario = async (cdp: Cdp, rootUrl: string) => {
  await cdp.send("Page.navigate", { url: rootUrl })
  await waitForProjectRow(cdp, fixture.projectName)
  // Opening the project is the person's first click, as in a browser: audio may start from here on.
  const row = z.object({ x: z.number(), y: z.number() }).parse(await evaluate(cdp, `(()=>{const button=[...document.querySelectorAll('button')].find((b)=>b.querySelector('div[title]')?.getAttribute('title')===${JSON.stringify(fixture.projectName)});const box=button.getBoundingClientRect();return {x:box.left+box.width/2,y:box.top+box.height/2}})()`))
  await clickAt(cdp, row.x, row.y)
  await waitForLoadedProject(cdp, fixture)
  await waitUntil(cdp, "document.querySelector('[role=dialog][data-project-loading]') === null", 120_000)
  // The product's own ready-to-play mark: the paused session is prepared, so Play has only the transport left to start.
  const ready = await waitUntil(cdp, "performance.getEntriesByName('daw:ready-to-play').length > 0", 20_000).then(() => true, () => false)
  const first = await playOnce(cdp)
  await stop(cdp)
  const second = await playOnce(cdp)
  await stop(cdp)
  const ruler = z.object({ left: z.number(), top: z.number() }).parse(await evaluate(cdp, "(()=>{const box=document.querySelector('[data-timeline-ruler=\"1\"]').getBoundingClientRect();return {left:box.left,top:box.top}})()"))
  await clickAt(cdp, ruler.left + 450, ruler.top + 40)
  await Bun.sleep(1000)
  const afterSeek = await playOnce(cdp)

  return { ready, first, second, afterSeek }
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? Number.NaN

test("a loaded project makes sound the moment Play is pressed, without a long task", async () => {
  const runtimeDirectory = await mkdtemp("/tmp/instant-play-runtime-")
  const runtimePath = path.join(runtimeDirectory, "runtime.js")
  await writeFile(runtimePath, "export {}\n")
  const results: Awaited<ReturnType<typeof scenario>>[] = []
  const load = os.loadavg()[0]

  try {
    await withProductionBrowserServer(path.join(import.meta.dir, "../../dist/client"), runtimePath, async (server) => {
      const rootUrl = server.url.toString()

      for (let run = 0; run < runs; run++) {
        // Autoplay policy stays at its default: only a real click may start audio, as in a person's browser.
        const launched = await launch({ executable: browser, args: ["--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--window-size=1440,900", "--disable-features=CalculateNativeWinOcclusion", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "about:blank"], env: process.env, profilePrefix: "dawinstant-", profileArgument: (profile) => `--user-data-dir=${profile}` })

        try {
          const cdp = await launched.attachPage("about:blank")
          await cdp.send("Page.enable")
          await cdp.send("Page.navigate", { url: rootUrl })
          await Bun.sleep(500)
          await importFixture(cdp, { archivePath: fixture.archive, tracks: fixture.tracks, clips: fixture.clips })
          await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: instrument })
          results.push(await scenario(cdp, rootUrl))
        } finally {
          await launched.quit()
        }
      }
    })

    const summary = {
      loadAverageAtStart: load,
      runs: results,
      medianFirstSoundMs: { first: median(results.map((r) => r.first.firstSoundMs)), second: median(results.map((r) => r.second.firstSoundMs)), afterSeek: median(results.map((r) => r.afterSeek.firstSoundMs)) },
    }

    await mkdir(path.dirname(artifactPath), { recursive: true })
    await writeFile(artifactPath, JSON.stringify(summary, null, 2))
    console.log(JSON.stringify(summary))

    for (const result of results) {
      expect(result.ready).toBe(true)
      expect(result.first.firstSoundMs).toBeLessThan(firstPlayBudgetMs)

      for (const attempt of [result.first, result.second, result.afterSeek]) {
        expect(attempt.longTasks.filter((task) => task.durationMs > longTaskMs)).toEqual([])
      }
    }
  } finally {
    await rm(runtimeDirectory, { recursive: true, force: true })
  }
}, 600_000)
