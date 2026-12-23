// One browser session: a fresh Helium process with a private profile, the 30-track fixture imported and opened, ready to drive.
import { statfs } from "node:fs/promises"
import { tmpdir } from "node:os"
import { z } from "zod"
import { launch } from "../contract/launch"
import { StepTimeout } from "../contract/timeout"
import * as drive from "../contract/drive"
import { type Fixture, type FixtureName, fixtureNames, fixtures } from "../contract/spec"
import { evaluate, type Cdp } from "../profile/cdp"
import { idleCadence, installScript } from "./page-scripts"
import { snapRefreshRate } from "./stats"

const minimumFreeBytes = 5 * 1024 ** 3

export const assertDiskSpace = async () => {
  const stats = await statfs(tmpdir())

  if (stats.bavail * stats.bsize < minimumFreeBytes) throw new Error("Less than 5 GiB of disk is free; stopping.")
}

export const defaultBrowser = process.platform === "win32" ? "C:\\Users\\jhonr\\AppData\\Local\\imput\\Helium\\Application\\chrome.exe" : "/Applications/Helium.app/Contents/MacOS/Helium"

// The window must render at full rate: no occlusion, background or timer throttling. A throttled window would show a low, steady frame rate that is not the app's.
const browserArguments = [
  "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--autoplay-policy=no-user-gesture-required",
  "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling",
  "--disable-features=CalculateNativeWinOcclusion", "--window-position=0,0", "--window-size=1440,900", "about:blank",
]

// The packaged desktop app serves the editor itself (daw://app/): no dev server, and its window needs only the DevTools port and a private profile.
const desktopArguments = ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"]

const fixtureSchema = z.union([
  z.enum(fixtureNames).transform((name) => fixtures[name]),
  z.object({ archive: z.string(), projectName: z.string(), tracks: z.number(), clips: z.number().optional() }),
])

const cadenceSchema = z.object({ hz: z.number(), visibility: z.string(), dpr: z.number(), width: z.number(), height: z.number() })

export type SessionInput = {
  readonly browser: string
  readonly rootUrl: string
  readonly fixture: FixtureName | Fixture
  // "desktop": `browser` is the packaged app's executable and `rootUrl` is its own URL.
  readonly target?: "web" | "desktop"
  readonly expectHz: number | undefined
  // Appended to the script installed before the app starts (deep profiling counters).
  readonly extraInstallScript?: string
  // Runs on the attached page before the first navigation (deep profiling enables its CDP domains here).
  readonly beforeNavigate?: (cdp: Cdp) => Promise<void>
}

export type Session = {
  readonly pid: number
  readonly profile: string
  readonly cdp: () => Cdp
  readonly attach: () => Promise<Cdp>
  readonly detach: () => void
  readonly screen: { hz: number; budgetMs: number; dpr: number; width: number; height: number }
  // Import: archive chosen until every row is shown. Open: project clicked until Play or Pause is enabled.
  readonly load: { importMs: number; openMs: number }
  readonly quit: () => Promise<void>
}

// Opening a fresh profile occasionally stalls before the editor mounts (the New project click is lost). That says nothing about the build, so a stalled open is repeated with a new browser; a failure after the project is open is never retried.
export const openSession = async (input: SessionInput): Promise<Session> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await openSessionOnce(input)
    } catch (error) {
      if (attempt === 3 || !(error instanceof StepTimeout)) throw error
      console.error(`[open failed, retrying] attempt ${attempt}: ${error.message.slice(0, 160)}`)
    }
  }
}

const openSessionOnce = async (input: SessionInput): Promise<Session> => {
  const spec = fixtureSchema.parse(input.fixture)
  const desktop = input.target === "desktop"

  const launched = await launch({
    executable: input.browser,
    args: desktop ? desktopArguments : browserArguments,
    env: desktop ? { ...process.env, DAW_BENCHMARK_STARTUP_TRACE: "1" } : process.env,
    profilePrefix: desktop ? "dawperf-ix-desktop-" : "dawperf-ix-",
    profileArgument: (profile) => `--user-data-dir=${profile}`,
  })

  let current: Cdp | undefined
  let urlPrefix = desktop ? input.rootUrl : "about:blank"

  try {
    const attach = async () => {
      const cdp = await launched.attachPage(urlPrefix)

      await cdp.send("Page.enable")
      await cdp.send("Page.bringToFront")
      // A window that is not frontmost keeps its focus state, so focus is emulated rather than relied on.
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true })
      current = cdp

      return cdp
    }

    const cdp = await attach()

    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `${installScript};\n${input.extraInstallScript ?? ""}` })
    await input.beforeNavigate?.(cdp)

    if (!desktop) await cdp.send("Page.navigate", { url: input.rootUrl })
    urlPrefix = input.rootUrl
    await Bun.sleep(500)
    const importStartedAt = performance.now()
    await drive.importFixture(cdp, { archivePath: spec.archive, tracks: spec.tracks, clips: spec.clips })
    // importFixture ends with a fixed settle wait that is not import time.
    const importMs = performance.now() - importStartedAt - drive.importSettleMs
    await Bun.sleep(2000)
    await cdp.send("Page.navigate", { url: input.rootUrl })
    await drive.waitForProjectRow(cdp, spec.projectName)
    const openStartedAt = performance.now()
    await drive.openProjectByName(cdp, spec.projectName)
    await drive.waitForLoadedProject(cdp, spec)
    const openMs = performance.now() - openStartedAt
    await drive.waitUntil(cdp, "document.querySelector('[aria-label=\"Playhead position\"]') !== null")
    await Bun.sleep(3000)
    await evaluate(cdp, "window.__ix.captureHome()")

    const cadence = cadenceSchema.parse(await evaluate(cdp, idleCadence))
    const snapped = snapRefreshRate(cadence.hz)

    if (cadence.visibility !== "visible") throw new Error(`The page is ${cadence.visibility}; the window must be visible.`)

    if (!snapped.trustworthy) throw new Error(`The idle frame rate is ${cadence.hz.toFixed(1)} Hz, which is no display rate: the window is throttled or the machine is busy.`)

    if (input.expectHz !== undefined && snapped.hz !== input.expectHz) throw new Error(`The window renders at ${snapped.hz} Hz, expected ${input.expectHz} Hz.`)

    return {
      pid: launched.pid,
      profile: launched.profile,
      cdp: () => {
        if (!current) throw new Error("No CDP session attached.")

        return current
      },
      load: { importMs, openMs },
      attach,
      detach: () => { current?.close(); current = undefined },
      screen: { hz: snapped.hz, budgetMs: 1000 / snapped.hz, dpr: cadence.dpr, width: cadence.width, height: cadence.height },
      quit: () => launched.quit(),
    }
  } catch (error) {
    await launched.quit()
    throw error
  }
}

const heapSchema = z.object({ usedSize: z.number() })

// JS heap after two forced collections, in MB.
export const forcedHeapMb = async (cdp: Cdp) => {
  await cdp.send("HeapProfiler.collectGarbage")
  await cdp.send("HeapProfiler.collectGarbage")

  return heapSchema.parse(await cdp.send("Runtime.getHeapUsage")).usedSize / 1024 ** 2
}
