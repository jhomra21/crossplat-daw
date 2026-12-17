import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { withProductionBrowserServer } from "./browser-harness"
import { clickPlay, importFixture, openProjectByName, waitForLoadedProject, waitForPlaying, waitForProjectRow, waitUntil } from "./contract/drive"
import { launch } from "./contract/launch"
import { fixtures } from "./contract/spec"
import { evaluate, type Cdp } from "./profile/cdp"

// Opening a project blocks the timeline behind a progress dialog until it can play. While the dialog is up Play is disabled and a
// Space press is ignored; once it closes Play works, also when a clip's media is missing.
// Needs fixtures/30-track-v2.dawproject and a production build:
// AGENT_BROWSER_EXECUTABLE_PATH=/Applications/Helium.app/Contents/MacOS/Helium bun test tools/performance/project-loading.browser.test.ts
// PROJECT_LOADING_ARTIFACT=<file> names the timings file; PROJECT_LOADING_SCREENSHOTS=<dir> slows the CPU and saves one image per phase.
const browser = Bun.env.AGENT_BROWSER_EXECUTABLE_PATH ?? "/Applications/Helium.app/Contents/MacOS/Helium"
const fixture = fixtures["30-track"]
const screenshotDirectory = Bun.env.PROJECT_LOADING_SCREENSHOTS
const artifactPath = Bun.env.PROJECT_LOADING_ARTIFACT ?? path.join(os.tmpdir(), "project-loading-timings.json")
// Master measured 0.4 s (complete media) and 0.9 s (one clip missing) from click to Pause on this machine; the budget is about twice the slower.

const clickToPlayingBudgetMs = 2000

const dialogSelector = "[role=dialog][data-project-loading]"

// Runs inside the page from the moment the project is opened, so no harness polling decides what it saw.
const installRecorder = (cdp: Cdp) => evaluate(cdp, `(()=>{
  const seen = window.__projectLoading = { dialogAt: null, hiddenAt: null, playDisabled: null, rootBusy: null, pauseWhileDialog: false, phases: [] }
  const watch = () => {
    const dialog = document.querySelector(${JSON.stringify(dialogSelector)})
    const play = document.querySelector("button[aria-label='Play']")

    if (dialog) {
      if (seen.dialogAt === null) {
        seen.dialogAt = performance.now()
        seen.playDisabled = play?.disabled === true && play.getAttribute("aria-disabled") === "true"
        seen.rootBusy = play?.parentElement?.closest("[aria-busy='true']") !== null
        document.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true, cancelable: true }))
        document.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", shiftKey: true, bubbles: true, cancelable: true }))
      }

      const phase = dialog.getAttribute("data-phase")

      if (phase && seen.phases[seen.phases.length - 1] !== phase) seen.phases.push(phase)
      if (document.querySelector("button[aria-label='Pause']")) seen.pauseWhileDialog = true
    } else if (seen.dialogAt !== null && seen.hiddenAt === null) seen.hiddenAt = performance.now()
  }
  new MutationObserver(watch).observe(document, { childList: true, subtree: true, attributes: true })
  watch()
  return true
})()`)

const readRecorder = (cdp: Cdp): Promise<{ dialogAt: number | null; hiddenAt: number | null; playDisabled: boolean | null; rootBusy: boolean | null; pauseWhileDialog: boolean; phases: string[] }> =>
  evaluate(cdp, "window.__projectLoading")

// Removes the stored file the fixture's clips share, so every clip's media reads as missing.
const removeOneAsset = (cdp: Cdp) => evaluate(cdp, `(async()=>{
  const find = async (directory) => {
    for await (const [name, handle] of directory.entries()) {
      if (handle.kind !== "directory") continue
      if (name === "assets") { for await (const [fileName] of handle.entries()) { await handle.removeEntry(fileName); return fileName } }
      const found = await find(handle)
      if (found) return found
    }
    return null
  }
  return find(await navigator.storage.getDirectory())
})()`)

const captureEachPhase = async (cdp: Cdp, directory: string, label: string) => {
  await mkdir(directory, { recursive: true })
  const captured = new Set<string>()

  for (let attempt = 0; attempt < 400; attempt += 1) {
    const phase = await evaluate(cdp, `document.querySelector(${JSON.stringify(dialogSelector)})?.getAttribute("data-phase") ?? null`)

    if (phase === null && captured.size > 0) return

    if (phase !== null && phase !== "ready" && !captured.has(phase)) {
      // The dialog fades in after a short delay, so wait for it before the capture.
      await Bun.sleep(400)
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" })
      await writeFile(path.join(directory, `${label}-${phase}.png`), Buffer.from(shot.data, "base64"))
      captured.add(phase)
    }

    await Bun.sleep(50)
  }
}

const openAndPlay = async (cdp: Cdp, rootUrl: string, label: string) => {
  await cdp.send("Page.navigate", { url: rootUrl })
  await waitForProjectRow(cdp, fixture.projectName)
  await installRecorder(cdp)
  const openedAt = Date.now()
  await openProjectByName(cdp, fixture.projectName)

  if (screenshotDirectory) await captureEachPhase(cdp, screenshotDirectory, label)
  await waitForLoadedProject(cdp, fixture)
  await waitUntil(cdp, `document.querySelector(${JSON.stringify(dialogSelector)}) === null`, 120_000)
  const dialogClosedAfterMs = Date.now() - openedAt
  // A Space or Shift+Space pressed behind the dialog was dropped, not queued: nothing starts once it closes.
  await Bun.sleep(500)
  const playingWithoutPress = await evaluate(cdp, "document.querySelector(\"button[aria-label='Pause']\") !== null")
  const clickedAt = Date.now()
  await clickPlay(cdp)
  await waitForPlaying(cdp)

  return { recorder: await readRecorder(cdp), playingWithoutPress, openToDialogClosedMs: dialogClosedAfterMs, clickToPlayingMs: Date.now() - clickedAt }
}

test("the timeline is blocked by the loading dialog until the project can play", async () => {
  const runtimeDirectory = await mkdtemp("/tmp/project-loading-runtime-")
  const runtimePath = path.join(runtimeDirectory, "runtime.js")
  await writeFile(runtimePath, "export {}\n")

  try {
    await withProductionBrowserServer(path.join(import.meta.dir, "../../dist/client"), runtimePath, async (server) => {
      const rootUrl = server.url.toString()
      const launched = await launch({ executable: browser, args: ["--remote-debugging-port=0", "--no-first-run", "--autoplay-policy=no-user-gesture-required", "--no-default-browser-check", "--window-size=1440,900", "about:blank"], env: process.env, profilePrefix: "dawloading-", profileArgument: (profile) => `--user-data-dir=${profile}` })

      try {
        const cdp = await launched.attachPage("about:blank")
        await cdp.send("Page.enable")
        await cdp.send("Page.navigate", { url: rootUrl })
        await Bun.sleep(500)
        await importFixture(cdp, { archivePath: fixture.archive, tracks: fixture.tracks, clips: fixture.clips })
        await Bun.sleep(2000)

        if (screenshotDirectory) await cdp.send("Emulation.setCPUThrottlingRate", { rate: 6 })
        const complete = await openAndPlay(cdp, rootUrl, "complete")

        if (screenshotDirectory) await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 })

        const removedFile = await removeOneAsset(cdp)
        const withMissingMedia = await openAndPlay(cdp, rootUrl, "missing-media")
        await writeFile(artifactPath, JSON.stringify({ fixture: fixture.projectName, clickToPlayingBudgetMs, removedFile, complete, withMissingMedia }, null, 2))
        console.log(JSON.stringify({ artifactPath, complete, withMissingMedia }))

        for (const run of [complete, withMissingMedia]) {
          expect(run.recorder.dialogAt).not.toBeNull()
          expect(run.recorder.playDisabled).toBe(true)
          expect(run.recorder.rootBusy).toBe(true)
          expect(run.recorder.pauseWhileDialog).toBe(false)
          expect(run.playingWithoutPress).toBe(false)
          expect(run.recorder.hiddenAt).not.toBeNull()

          // The CPU is slowed to catch each phase on camera, which is not the budget's machine.
          if (!screenshotDirectory) expect(run.clickToPlayingMs).toBeLessThan(clickToPlayingBudgetMs)
        }

        expect(removedFile).not.toBeNull()
      } finally {
        await launched.quit()
      }
    })
  } finally {
    await rm(runtimeDirectory, { recursive: true, force: true })
  }
}, 300_000)
