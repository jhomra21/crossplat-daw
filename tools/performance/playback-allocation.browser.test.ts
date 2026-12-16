import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { evaluate } from "./profile/cdp"
import { withProductionBrowserServer } from "./browser-harness"
import { importFixture, waitForLoadedProject, waitUntil } from "./contract/drive"
import { launch } from "./contract/launch"
import { fixtures } from "./contract/spec"
import { allocationReportSchema, allocationShim, allocationTable, totalMegabytesPerSecond } from "./allocation-attribution"

// Plays the 30-track fixture for 30 s with Follow on and reports which call sites allocate typed arrays (MB/s), as a table and as
// acceptance-reports/perf-w4-garbage/playback-allocation.json. ALLOCATION_DIST points at an unminified build
// (bunx vite build --minify false --outDir <dir>) so the call sites carry function names; default is dist/client.
// AGENT_BROWSER_EXECUTABLE_PATH=/Applications/Helium.app/Contents/MacOS/Helium bun test tools/performance/playback-allocation.browser.test.ts
const browser = Bun.env.AGENT_BROWSER_EXECUTABLE_PATH ?? "/Applications/Helium.app/Contents/MacOS/Helium"
const fixture = fixtures["30-track"]
const distribution = Bun.env.ALLOCATION_DIST ?? path.join(import.meta.dir, "../../dist/client")
const artifact = path.join(import.meta.dir, "../../acceptance-reports/perf-w4-garbage/playback-allocation.json")
const windowMs = 30_000
// Typed-array allocation on the main isolate over the window: master measured 7.1 MB/s before the waveform tile read-ahead and page
// transfer changes and 5.6 MB/s after; the budget sits between them, so a return to the old read pattern fails.

const totalBudgetMegabytesPerSecond = 6.5

test("playing the 30-track fixture with Follow on stays within the typed-array allocation budget", async () => {
  const runtimeDirectory = await mkdtemp("/tmp/playback-allocation-runtime-")
  const runtimePath = path.join(runtimeDirectory, "runtime.js")
  await writeFile(runtimePath, "export {}\n")

  try {
    await withProductionBrowserServer(distribution, runtimePath, async (server) => {
      const launched = await launch({
        executable: browser,
        args: ["--remote-debugging-port=0", "--no-first-run", "--autoplay-policy=no-user-gesture-required", "--no-default-browser-check", "--window-size=1440,900", "about:blank"],
        env: process.env,
        profilePrefix: "dawalloc-",
        profileArgument: (profile) => `--user-data-dir=${profile}`,
      })

      try {
        const cdp = await launched.attachPage("about:blank")
        await cdp.send("Page.enable")
        await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: allocationShim })
        await cdp.send("Page.navigate", { url: server.url.toString() })
        await Bun.sleep(500)
        await importFixture(cdp, { archivePath: fixture.archive, tracks: fixture.tracks, clips: fixture.clips })
        await waitForLoadedProject(cdp, { tracks: fixture.tracks, clips: fixture.clips })
        await evaluate(cdp, "(()=>{const follow=document.querySelector('button[aria-label=\"Follow\"]');if(follow?.getAttribute('aria-pressed')!=='true')follow?.click()})()")
        await waitUntil(cdp, "document.querySelector('button[aria-label=\"Follow\"]')?.getAttribute('aria-pressed')==='true'", 10_000)
        await evaluate(cdp, "document.querySelector(\"button[aria-label='Play']\")?.click()")
        await waitUntil(cdp, "document.querySelector(\"button[aria-label='Pause']\") !== null", 60_000)
        await evaluate(cdp, "window.__allocation.reset()")
        await Bun.sleep(windowMs)
        const report = allocationReportSchema.parse(await evaluate(cdp, "window.__allocation.read()"))

        await mkdir(path.dirname(artifact), { recursive: true })
        await writeFile(artifact, JSON.stringify(report, null, 2) + "\n")
        console.log(allocationTable(report))

        const pageWrites = report.messages.find((message) => message.type === "write-asset-page")

        expect(totalMegabytesPerSecond(report)).toBeLessThan(totalBudgetMegabytesPerSecond)
        // Playback refills pages during the window, and every page moves to the worklet instead of being copied.
        expect(pageWrites?.posts ?? 0).toBeGreaterThan(0)
        expect(pageWrites?.transferredBytes).toBe(pageWrites?.planeBytes)
      } finally {
        await launched.quit()
      }
    })
  } finally {
    await rm(runtimeDirectory, { recursive: true, force: true })
  }
}, 300_000)
