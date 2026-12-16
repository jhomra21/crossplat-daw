import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { evaluate } from "./profile/cdp"
import { withProductionBrowserServer } from "./browser-harness"
import { importFixture, waitForLoadedProject, waitUntil } from "./contract/drive"
import { launch } from "./contract/launch"
import { fixtures } from "./contract/spec"

// A hidden tab runs no animation frames, and the web engine's schedule used to be refilled from the animation-frame tick, so playback went
// silent once the first scheduled window ran out (about 30 s). This plays the 30-track fixture with its tab covered by another tab and
// requires the refill to keep writing pages and the output to keep sounding past 40 s.
// Needs fixtures/30-track-v2.dawproject (see tools/performance/fixtures/README) and a production build:
// AGENT_BROWSER_EXECUTABLE_PATH=/Applications/Helium.app/Contents/MacOS/Helium bun test tools/performance/web-background-playback.browser.test.ts
const browser = Bun.env.AGENT_BROWSER_EXECUTABLE_PATH ?? "/Applications/Helium.app/Contents/MacOS/Helium"
const fixture = fixtures["30-track"]
const playSeconds = 52
const silentAfterSeconds = 40

// Counts the page writes the refill makes and taps the context output with an analyser that is read on demand: a hidden page runs no
// animation frames to sample it. Its window (32768 frames) covers most of a second.
const instrument = `(()=>{
const stats={pageWrites:0,read:()=>0}
window.__backgroundPlayback=stats
const post=MessagePort.prototype.postMessage
MessagePort.prototype.postMessage=function(message,...rest){
if(message&&message.type==='write-asset-page')stats.pageWrites++
return post.call(this,message,...rest)}
const connect=AudioNode.prototype.connect
AudioNode.prototype.connect=function(target,...rest){
const result=connect.call(this,target,...rest)
if(target instanceof AudioDestinationNode){const analyser=this.context.createAnalyser();analyser.fftSize=32768;connect.call(this,analyser);const data=new Float32Array(analyser.fftSize)
stats.read=()=>{analyser.getFloatTimeDomainData(data);let peak=0;for(const v of data)peak=Math.max(peak,Math.abs(v));return peak}}
return result}
})()`

const sampleSchema = z.object({ hidden: z.boolean(), pageWrites: z.number(), peak: z.number() })

test("the web engine keeps refilling and sounding while its tab is hidden", async () => {
  const runtimeDirectory = await mkdtemp("/tmp/background-playback-runtime-")
  const runtimePath = path.join(runtimeDirectory, "runtime.js")
  await writeFile(runtimePath, "export {}\n")

  try {
    await withProductionBrowserServer(path.join(import.meta.dir, "../../dist/client"), runtimePath, async (server) => {
      const launched = await launch({
        executable: browser,
        args: ["--remote-debugging-port=0", "--no-first-run", "--autoplay-policy=no-user-gesture-required", "--no-default-browser-check", "--window-size=1440,900", "about:blank"],
        env: process.env,
        profilePrefix: "dawbackground-",
        profileArgument: (profile) => `--user-data-dir=${profile}`,
      })

      try {
        const cdp = await launched.attachPage("about:blank")
        await cdp.send("Page.enable")
        await cdp.send("Runtime.enable")
        await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: instrument })
        await cdp.send("Page.navigate", { url: server.url.toString() })
        await Bun.sleep(500)
        await importFixture(cdp, { archivePath: fixture.archive, tracks: fixture.tracks, clips: fixture.clips })
        await waitForLoadedProject(cdp, { tracks: fixture.tracks, clips: fixture.clips })
        await evaluate(cdp, "document.querySelector(\"button[aria-label='Play']\")?.click()")
        await waitUntil(cdp, "document.querySelector(\"button[aria-label='Pause']\") !== null", 60_000)

        // A new tab opens in front, which hides the one that is playing.
        const port = Number((await readFile(path.join(launched.profile, "DevToolsActivePort"), "utf8")).split("\n")[0])
        expect((await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).ok).toBe(true)
        await waitUntil(cdp, "document.visibilityState === 'hidden'", 10_000)

        const samples: z.infer<typeof sampleSchema>[] = []

        for (let second = 0; second < playSeconds; second++) {
          await Bun.sleep(1000)
          samples.push(sampleSchema.parse(await evaluate(cdp, "({hidden:document.visibilityState==='hidden',pageWrites:window.__backgroundPlayback.pageWrites,peak:window.__backgroundPlayback.read()})")))
        }

        console.log(JSON.stringify({ backgroundPlayback: { hidden: samples.every((entry) => entry.hidden), pageWrites: samples.map((entry) => entry.pageWrites), peaks: samples.map((entry) => Number(entry.peak.toFixed(3))) } }))
        expect(samples.every((entry) => entry.hidden)).toBe(true)
        // The refill is still writing pages after the first window has run out.
        expect(samples.at(-1)?.pageWrites ?? 0).toBeGreaterThan(samples[silentAfterSeconds - 1]?.pageWrites ?? 0)
        expect(Math.min(...samples.slice(silentAfterSeconds).map((entry) => entry.peak))).toBeGreaterThan(0)
      } finally {
        await launched.quit()
      }
    })
  } finally {
    await rm(runtimeDirectory, { recursive: true, force: true })
  }
}, 300_000)
