import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { launch } from "../contract/launch"
import { withProductionBrowserServer } from "../browser-harness"
import * as drive from "../contract/drive"
import { evaluate } from "../profile/cdp"

const dir = await mkdtemp(path.join(tmpdir(), "p2dbg-"))
const runtime = path.join(dir, "runtime.js")

await writeFile(runtime, "export {}\n")
await withProductionBrowserServer(path.resolve(process.argv[2] ?? ""), runtime, async (server) => {
  const launched = await launch({ executable: "/Applications/Helium.app/Contents/MacOS/Helium", args: ["--remote-debugging-port=0", "--no-first-run", "--window-size=1440,900", "about:blank"], env: process.env, profilePrefix: "p2dbg-", profileArgument: (profile) => `--user-data-dir=${profile}` })
  const cdp = await launched.attachPage("about:blank")

  await cdp.send("Page.enable")
  await cdp.send("Page.navigate", { url: server.url.toString() })
  await Bun.sleep(3000)
  const started = performance.now()

  await drive.importFixture(cdp, { archivePath: process.argv[3] ?? "", tracks: 7, clips: 96 }).catch((error) => console.log("import wait ended:", String(error).slice(0, 80)))
  console.log("seconds", (performance.now() - started) / 1000)
  console.log(JSON.stringify(await evaluate(cdp, "({url: location.href, selectTracks: document.querySelectorAll('[aria-label^=\"Select track \"]').length, clipTitles: [...document.querySelectorAll('[title$=\" Clip\"]')].length, anyTitles: [...document.querySelectorAll('[title]')].map(e=>e.title).slice(0,40), text: document.body.innerText.slice(0,300)})")))
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" })

  await writeFile("/tmp/p2-dbg.png", Buffer.from(String(shot.data), "base64"))
  await launched.quit()
})
