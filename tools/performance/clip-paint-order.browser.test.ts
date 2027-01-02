import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { CLIP_TITLE_HEADER_H } from "~/components/timeline/clip-content-painter"
import { withProductionBrowserServer } from "./browser-harness"
import { clickPlay, importFixture, openProjectByName, waitForLoadedProject, waitForPlaying, waitForProjectRow } from "./contract/drive"
import { launch } from "./contract/launch"
import { fixtures } from "./contract/spec"
import { evaluate, type Cdp } from "./profile/cdp"
import { layerTree } from "./profile/layer-tree"

// The canvas with the waveforms is a composited layer, and anything that paints after it and overlaps it gets an "Overlap" layer of its own.
// While the 30-track fixture plays, a clip may own such a layer for its name only: one that draws and is taller than the title bar is a clip-sized tile that costs memory.
// Needs fixtures/30-track-v2.dawproject and a production build:
// AGENT_BROWSER_EXECUTABLE_PATH=/Applications/Helium.app/Contents/MacOS/Helium bun test tools/performance/clip-paint-order.browser.test.ts
const browser = Bun.env.AGENT_BROWSER_EXECUTABLE_PATH ?? "/Applications/Helium.app/Contents/MacOS/Helium"
const fixture = fixtures["30-track"]

const ownedByClip = async (cdp: Cdp, backendNodeId: number) => {
  const { object } = z.object({ object: z.object({ objectId: z.string() }) }).parse(await cdp.send("DOM.resolveNode", { backendNodeId }))
  const { result } = z.object({ result: z.object({ value: z.boolean() }) }).parse(await cdp.send("Runtime.callFunctionOn", { objectId: object.objectId, returnByValue: true, functionDeclaration: "function () { return (this instanceof Element ? this : this.parentElement).closest('[data-timeline-clip-id]') !== null }" }))

  return result.value
}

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
        const titleBarHeight = CLIP_TITLE_HEADER_H * z.number().parse(await evaluate(cdp, "devicePixelRatio"))
        const clipOverlaps = []

        for (const layer of layers) {
          if (!layer.drawsContent || !layer.reasons.includes("Overlap") || layer.height <= titleBarHeight || layer.backendNodeId === undefined) continue

          if (await ownedByClip(cdp, layer.backendNodeId)) clipOverlaps.push(`${layer.width}x${layer.height} ${layer.element}`)
        }

        console.log(JSON.stringify({ canvases: canvases.length, clipOverlaps }))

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
