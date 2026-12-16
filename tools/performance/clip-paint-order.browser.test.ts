import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { withProductionBrowserServer } from "./browser-harness"
import { clickPlay, importFixture, openProjectByName, waitForLoadedProject, waitForPlaying, waitForProjectRow } from "./contract/drive"
import { launch } from "./contract/launch"
import { fixtures } from "./contract/spec"
import { layerTree } from "./profile/layer-tree"

// A waveform canvas is a composited layer, and anything that paints after it and overlaps it gets a second, "Overlap" layer of its own.
// While the 30-track fixture plays, no clip may own such a layer: every Overlap layer here would be a clip-sized tile that costs memory.
// Needs fixtures/30-track-v2.dawproject and a production build:
// AGENT_BROWSER_EXECUTABLE_PATH=/Applications/Helium.app/Contents/MacOS/Helium bun test tools/performance/clip-paint-order.browser.test.ts
const browser = Bun.env.AGENT_BROWSER_EXECUTABLE_PATH ?? "/Applications/Helium.app/Contents/MacOS/Helium"
const fixture = fixtures["30-track"]

test("playing the 30-track fixture leaves no overlap layer over a clip waveform canvas", async () => {
  const runtimeDirectory = await mkdtemp("/tmp/clip-paint-order-runtime-")
  const runtimePath = path.join(runtimeDirectory, "runtime.js")
  await writeFile(runtimePath, "export {}\n")

  try {
    await withProductionBrowserServer(path.join(import.meta.dir, "../../dist/client"), runtimePath, async (server) => {
      const rootUrl = server.url.toString()
      const launched = await launch({ executable: browser, args: ["--remote-debugging-port=0", "--no-first-run", "--autoplay-policy=no-user-gesture-required", "--no-default-browser-check", "--window-size=1440,900", "about:blank"], env: process.env, profilePrefix: "dawpaint-", profileArgument: (profile) => `--user-data-dir=${profile}` })

      try {
        const cdp = await launched.attachPage("about:blank")
        await cdp.send("Page.enable")
        await cdp.send("Page.navigate", { url: rootUrl })
        await Bun.sleep(500)
        await importFixture(cdp, { archivePath: fixture.archive, tracks: fixture.tracks, clips: fixture.clips })
        await Bun.sleep(2000)
        await cdp.send("Page.navigate", { url: rootUrl })
        await waitForProjectRow(cdp, fixture.projectName)
        await openProjectByName(cdp, fixture.projectName)
        await waitForLoadedProject(cdp, fixture)
        await clickPlay(cdp)
        await waitForPlaying(cdp)
        await Bun.sleep(5000)
        const layers = await layerTree(cdp)
        const canvases = layers.filter((layer) => layer.reasons.includes("Canvas"))
        const canvasHeight = Math.min(...canvases.map((layer) => layer.height))
        const canvasWidths = new Set(canvases.map((layer) => layer.width))
        // The overlap layer a clip used to get was as wide as its canvas and one to two canvases tall; the sticky headers share the width but are shorter.
        const clipOverlaps = layers.filter((layer) => layer.reasons.includes("Overlap") && canvasWidths.has(layer.width) && layer.height >= canvasHeight && layer.height <= 3 * canvasHeight)
        console.log(JSON.stringify({ canvases: canvases.length, clipOverlaps: clipOverlaps.map((layer) => `${layer.width}x${layer.height} ${layer.element}`) }))

        expect(canvases.length).toBeGreaterThan(0)
        expect(clipOverlaps).toEqual([])
      } finally {
        await launched.quit()
      }
    })
  } finally {
    await rm(runtimeDirectory, { recursive: true, force: true })
  }
}, 180_000)
