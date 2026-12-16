import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { evaluate } from "./profile/cdp"
import { withProductionBrowserServer } from "./browser-harness"
import { importFixture, waitForLoadedProject, waitUntil } from "./contract/drive"
import { launch } from "./contract/launch"
import { fixtures } from "./contract/spec"

// The 30-track fixture (60 s of audio) plays for more than two minutes on the web engine by looping, with a seek in the middle. The engine must keep
// refilling its paged sources: the transport keeps playing, the playhead keeps moving, the output keeps sounding, and no timeline
// clip is installed as whole PCM (a worklet register-asset message holding more than a few seconds of audio).
// Needs fixtures/30-track-v2.dawproject (see tools/performance/fixtures/README) and a production build:
// AGENT_BROWSER_EXECUTABLE_PATH=/Applications/Helium.app/Contents/MacOS/Helium bun test tools/performance/web-paged-playback.browser.test.ts
const browser = Bun.env.AGENT_BROWSER_EXECUTABLE_PATH ?? "/Applications/Helium.app/Contents/MacOS/Helium"
const fixture = fixtures["30-track"]
const playSeconds = 125
const wholePcmFrames = 5 * 48_000

// Counts what the page posts to a worklet port and taps the context output with an analyser, so the test reads what is audible.
const instrument = `(()=>{
const stats={registered:[],pageWrites:0,peak:0}
window.__pagedPlayback=stats
const post=MessagePort.prototype.postMessage
MessagePort.prototype.postMessage=function(message,...rest){
if(message&&message.type==='register-asset')stats.registered.push(message.planes?.[0]?.length??0)
if(message&&message.type==='write-asset-page')stats.pageWrites++
return post.call(this,message,...rest)}
const connect=AudioNode.prototype.connect
AudioNode.prototype.connect=function(target,...rest){
const result=connect.call(this,target,...rest)
if(target instanceof AudioDestinationNode){const analyser=this.context.createAnalyser();analyser.fftSize=2048;connect.call(this,analyser);const data=new Float32Array(analyser.fftSize)
const read=()=>{analyser.getFloatTimeDomainData(data);let peak=0;for(const v of data)peak=Math.max(peak,Math.abs(v));stats.peak=Math.max(stats.peak,peak);requestAnimationFrame(read)}
read()}
return result}
})()`

const sampleSchema = z.object({ playing: z.boolean(), playhead: z.number(), peak: z.number(), registered: z.array(z.number()), pageWrites: z.number() })

const sample = async (cdp: Parameters<typeof evaluate>[0]) => sampleSchema.parse(await evaluate(cdp, `(()=>{const s=window.__pagedPlayback;const peak=s.peak;s.peak=0;return {playing:document.querySelector("button[aria-label='Pause']")!==null,playhead:Number(document.querySelector('[aria-label="Playhead position"]')?.getAttribute('aria-valuenow')??0),peak,registered:s.registered,pageWrites:s.pageWrites}})()`))

test("the web engine plays the 30-track fixture past two minutes through a seek and a loop from paged sources", async () => {
  const runtimeDirectory = await mkdtemp("/tmp/paged-playback-runtime-")
  const runtimePath = path.join(runtimeDirectory, "runtime.js")
  await writeFile(runtimePath, "export {}\n")

  try {
    await withProductionBrowserServer(path.join(import.meta.dir, "../../dist/client"), runtimePath, async (server) => {
      const launched = await launch({
        executable: browser,
        args: ["--remote-debugging-port=0", "--no-first-run", "--autoplay-policy=no-user-gesture-required", "--no-default-browser-check", "--window-size=1440,900", "--disable-features=CalculateNativeWinOcclusion", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "about:blank"],
        env: process.env,
        profilePrefix: "dawpaged-",
        profileArgument: (profile) => `--user-data-dir=${profile}`,
      })

      try {
        const cdp = await launched.attachPage("about:blank")
        await cdp.send("Page.enable")
        await cdp.send("Runtime.enable")
        const problems: string[] = []
        cdp.on("Runtime.consoleAPICalled", (event) => { if (event.type === "error" || event.type === "warning") problems.push(JSON.stringify(event.args.map((arg: { value?: unknown; description?: string }) => arg.value ?? arg.description)).slice(0, 1500)) })
        await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: instrument })
        await cdp.send("Page.navigate", { url: server.url.toString() })
        await Bun.sleep(500)
        await importFixture(cdp, { archivePath: fixture.archive, tracks: fixture.tracks, clips: fixture.clips })
        await waitForLoadedProject(cdp, { tracks: fixture.tracks, clips: fixture.clips })
        // A real pointer: the ruler's top half draws the loop brace, its lower half scrubs.
        const mouse = async (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) => cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 })
        const ruler = z.object({ left: z.number(), top: z.number() }).parse(await evaluate(cdp, "(()=>{const box=document.querySelector('[data-timeline-ruler=\"1\"]').getBoundingClientRect();return {left:box.left,top:box.top}})()"))
        await evaluate(cdp, "document.querySelector(\"button[aria-label='Loop region']\")?.click()")
        await mouse("mousePressed", ruler.left + 300, ruler.top + 4)
        await mouse("mouseMoved", ruler.left + 500, ruler.top + 4)
        await mouse("mouseMoved", ruler.left + 700, ruler.top + 4)
        await mouse("mouseReleased", ruler.left + 700, ruler.top + 4)
        await evaluate(cdp, "document.querySelector(\"button[aria-label='Play']\")?.click()")
        await waitUntil(cdp, "document.querySelector(\"button[aria-label='Pause']\") !== null", 60_000)

        const samples: z.infer<typeof sampleSchema>[] = []
        const seekAtSec = 75

        for (let second = 0; second < playSeconds; second++) {
          await Bun.sleep(1000)

          if (second === seekAtSec) { await mouse("mousePressed", ruler.left + 450, ruler.top + 40); await mouse("mouseReleased", ruler.left + 450, ruler.top + 40) }

          samples.push(await sample(cdp))
        }

        const last = samples.at(-1)
        console.log(JSON.stringify({ pagedPlayback: { pageWrites: last?.pageWrites, registered: last?.registered, playheads: samples.map((entry) => Math.round(entry.playhead)), peaks: samples.map((entry) => Number(entry.peak.toFixed(3))) } }))

        console.log(JSON.stringify({ problems: problems.slice(0, 12) }))
        expect(samples.every((entry) => entry.playing)).toBe(true)
        expect(samples.filter((entry, index) => index > 0 && entry.playhead !== samples[index - 1]?.playhead).length).toBeGreaterThan(playSeconds * 0.9)
        // The brace wrapped the playhead at least twice.
        expect(samples.filter((entry, index) => index > 0 && entry.playhead < (samples[index - 1]?.playhead ?? 0) - 1).length).toBeGreaterThanOrEqual(2)

        // Every ten-second stretch sounds: a silent stretch is a refill that stopped.
        for (let start = 0; start + 10 <= samples.length; start += 10) expect(Math.max(...samples.slice(start, start + 10).map((entry) => entry.peak))).toBeGreaterThan(0)
        expect(last?.pageWrites ?? 0).toBeGreaterThan(0)
        expect((last?.registered ?? []).filter((frames) => frames > wholePcmFrames)).toEqual([])
      } finally {
        await launched.quit()
      }
    })
  } finally {
    await rm(runtimeDirectory, { recursive: true, force: true })
  }
}, 600_000)
