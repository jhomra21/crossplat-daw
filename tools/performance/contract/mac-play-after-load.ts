#!/usr/bin/env bun
// Packaged macOS check of the loading gate: open the 30-track fixture, press Play inside the page the moment the loading dialog
// closes, and require the host to be playing every try. A Play that the paused-preview retirement cancelled would show as a
// "cancelled" line in the app's output.
// Usage: bun tools/performance/contract/mac-play-after-load.ts --out <absolute file.json> [--tries 10]
// Build first: VST3_SDK_PATH=<sdk> bun run package (apps/desktop) and bun run build (packages/control-cli).
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { evaluate } from "../profile/cdp"
import { importFixture, openProjectByName, waitForProjectRow, waitUntil } from "./drive"
import { launch } from "./launch"
import { argumentValue, fixtures, root } from "./spec"
import { runCommand } from "./timeout"

const out = argumentValue("--out", "")
const tries = z.coerce.number().int().positive().parse(argumentValue("--tries", "10"))
const executable = Bun.env.PERF_MAC_APP ?? path.join(root, "apps/desktop/out/Crossplat DAW-darwin-arm64/Crossplat DAW.app/Contents/MacOS/Crossplat-DAW")
const cli = path.join(root, "packages/control-cli/dist/daw-control.js")
const fixture = fixtures["30-track"]

if (!path.isAbsolute(out)) throw new Error("--out must be an absolute file.")

const attemptSchema = z.object({ pressAt: z.number().nullable(), pauseAt: z.number().nullable() })
const transportSchema = z.object({ data: z.object({ state: z.string() }) })

// Presses Play in the page when the dialog that was up is gone, and stamps the first Pause that follows.
const armPress = (cdp: Parameters<typeof evaluate>[0]) => evaluate(cdp, `(()=>{
  const seen = window.__attempt = { pressAt: null, pauseAt: null }
  let dialogSeen = false
  const check = () => {
    const dialog = document.querySelector("[role=dialog][data-project-loading]")
    const play = document.querySelector("button[aria-label='Play']")

    if (dialog) dialogSeen = true
    if (seen.pressAt === null && dialogSeen && !dialog && play && !play.disabled) { seen.pressAt = performance.now(); play.click() }
    if (seen.pressAt !== null && seen.pauseAt === null && document.querySelector("button[aria-label='Pause']")) seen.pauseAt = performance.now()
  }
  new MutationObserver(check).observe(document, { childList: true, subtree: true, attributes: true })
  return true
})()`)

const main = async () => {
  const launched = await launch({ executable, args: ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"], env: process.env, profilePrefix: "dawperf-mac-play-", profileArgument: (profile) => `--user-data-dir=${profile}` })

  try {
    const cdp = await launched.attachPage("daw://app/")
    await cdp.send("Page.enable")
    await importFixture(cdp, { archivePath: fixture.archive, tracks: fixture.tracks, clips: fixture.clips })
    const attempts: { pressToPlayingMs: number | null; hostState: string }[] = []

    for (let attempt = 0; attempt < tries; attempt += 1) {
      await cdp.send("Page.navigate", { url: "daw://app/" })
      await waitForProjectRow(cdp, fixture.projectName)
      await armPress(cdp)
      await openProjectByName(cdp, fixture.projectName)
      await waitUntil(cdp, "window.__attempt.pauseAt !== null", 30_000).catch(() => undefined)
      const stamps = attemptSchema.parse(await evaluate(cdp, "window.__attempt"))

      const { text } = await runCommand("control CLI transport status", ["bun", cli, "host", "transport-status"], { timeoutMs: 30_000, env: { ...process.env, DAW_DESKTOP_USER_DATA: launched.profile, DAW_CONTROL_AUTH_PATH: path.join(launched.profile, "control-auth.json") } })
      const hostState = transportSchema.parse(JSON.parse(text)).data.state
      attempts.push({ pressToPlayingMs: stamps.pressAt !== null && stamps.pauseAt !== null ? stamps.pauseAt - stamps.pressAt : null, hostState })
    }

    const cancelledLines = launched.output().split("\n").filter((line) => line.includes("cancelled"))
    const played = attempts.filter((entry) => entry.pressToPlayingMs !== null && entry.hostState === "playing").length
    await writeFile(out, JSON.stringify({ app: executable, tries, played, cancelledLines, attempts }, null, 2))
    console.log(JSON.stringify({ tries, played, cancelledLines: cancelledLines.length, pressToPlayingMs: attempts.map((entry) => entry.pressToPlayingMs === null ? null : Math.round(entry.pressToPlayingMs)) }))

    if (played !== tries || cancelledLines.length > 0) process.exitCode = 1
  } finally {
    await launched.quit()
  }
}

await main()
