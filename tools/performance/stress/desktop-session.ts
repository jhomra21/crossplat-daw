// Opens the packaged desktop app on a stress archive and returns the same Session the browser harness drives, so the in-page
// interaction and frame code (page-scripts.ts, interactions.ts) is shared and nothing is copied. The app is launched with a private
// profile (--user-data-dir plus DAW_DESKTOP_USER_DATA and DAW_CONTROL_AUTH_PATH, set by launch()), never the installed app's data.
// Written in phase 1, never run. A hook in session.ts that takes the launch arguments, root URL and fixture would let openSession serve
// both targets; until then this repeats its short open sequence.
import { z } from "zod"
import { launch } from "../contract/launch"
import * as drive from "../contract/drive"
import { evaluate, type Cdp } from "../profile/cdp"
import { idleCadence, installScript } from "../interactions/page-scripts"
import type { Session } from "../interactions/session"
import { snapRefreshRate } from "../interactions/stats"
import { planCounts, planProject } from "./plan"
import { findSpec } from "./spec"

export const packagedApp = "apps/desktop/out/Crossplat DAW-darwin-arm64/Crossplat DAW.app/Contents/MacOS/Crossplat-DAW"

const cadenceSchema = z.object({ hz: z.number(), visibility: z.string(), dpr: z.number(), width: z.number(), height: z.number() })

// The editor's own counts: tracks include the groups and returns the plan creates; clips are audio plus MIDI.
// Unverified: whether the editor adds a master row to the track count (the 30-track fixture shows 31 for 30 tracks) and whether off-screen clips are in the DOM.
export const stressFixture = (specId: string, archivePath: string) => {
  const spec = findSpec(specId)
  const counts = planCounts(planProject(spec))

  return { archive: archivePath, projectName: spec.title, tracks: counts.tracks + counts.groups + counts.returns, clips: counts.audioClips + counts.midiClips }
}

export const openDesktopSession = async (input: { executable: string; specId: string; archivePath: string; expectHz: number | undefined }): Promise<Session> => {
  const fixture = stressFixture(input.specId, input.archivePath)
  const launched = await launch({
    executable: input.executable,
    args: ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"],
    env: { ...process.env, DAW_BENCHMARK_STARTUP_TRACE: "1" },
    profilePrefix: "dawperf-stress-mac-",
    profileArgument: (profile) => `--user-data-dir=${profile}`,
  })
  let current: Cdp | undefined

  try {
    const attach = async () => {
      const cdp = await launched.attachPage("daw://app/")

      await cdp.send("Page.enable")
      await cdp.send("Page.bringToFront")
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true })
      current = cdp

      return cdp
    }

    const cdp = await attach()

    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: installScript })
    await cdp.send("Page.navigate", { url: "daw://app/" })
    await Bun.sleep(500)
    await drive.importFixture(cdp, fixture)
    await Bun.sleep(2000)
    await cdp.send("Page.navigate", { url: "daw://app/" })
    await drive.waitForProjectRow(cdp, fixture.projectName)
    await drive.openProjectByName(cdp, fixture.projectName)
    await drive.waitForLoadedProject(cdp, fixture)
    await drive.waitUntil(cdp, "document.querySelector('[aria-label=\"Playhead position\"]') !== null")
    await Bun.sleep(3000)
    await evaluate(cdp, "window.__ix.captureHome()")

    const cadence = cadenceSchema.parse(await evaluate(cdp, idleCadence))
    const snapped = snapRefreshRate(cadence.hz)

    if (cadence.visibility !== "visible") throw new Error(`The window is ${cadence.visibility}; it must be visible.`)
    if (!snapped.trustworthy) throw new Error(`The idle frame rate is ${cadence.hz.toFixed(1)} Hz, which is no display rate.`)
    if (input.expectHz !== undefined && snapped.hz !== input.expectHz) throw new Error(`The window renders at ${snapped.hz} Hz, expected ${input.expectHz} Hz.`)

    return {
      pid: launched.pid,
      cdp: () => { if (!current) throw new Error("No CDP session attached."); return current },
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
