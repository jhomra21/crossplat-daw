#!/usr/bin/env bun
// Time from navigation start to the editor's timeline ruler on a new project, on a production build served from <dist/client>, in
// a private Helium profile with the product marks on (the contract harness's marks). Usage: bun tools/performance/open-timing.ts <dist/client> [runs]
import path from "node:path"
import { z } from "zod"
import { evaluate } from "./profile/cdp"
import { withProductionBrowserServer } from "./browser-harness"
import { launch } from "./contract/launch"

const client = path.resolve(Bun.argv[2] ?? "")
const runs = Number(Bun.argv[3] ?? "7")
const browser = process.env.PERF_BROWSER ?? "/Applications/Helium.app/Contents/MacOS/Helium"
const times: number[] = []

await withProductionBrowserServer(client, "/dev/null", async (server) => {
  for (let run = 0; run < runs; run += 1) {
    const launched = await launch({ executable: browser, args: ["--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--window-size=1440,900", "about:blank"], env: process.env, profilePrefix: "dawopen-", profileArgument: (profile) => `--user-data-dir=${profile}` })

    try {
      const cdp = await launched.attachPage("about:blank")
      await cdp.send("Page.enable")
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "globalThis.__dawBenchmarkMarks = true" })
      await cdp.send("Page.navigate", { url: server.url.toString() })

      const clicker = "[...document.querySelectorAll('button')].find((e)=>e.textContent?.trim()==='New project')?.click()"
      const startedAt = performance.now()

      while (!(await evaluate(cdp, "performance.getEntriesByName('daw:editor-interactive').length>0"))) {
        if (performance.now() - startedAt > 30_000) throw new Error("The editor never became interactive.")
        await evaluate(cdp, clicker)
        await Bun.sleep(20)
      }

      times.push(z.number().parse(await evaluate(cdp, "performance.getEntriesByName('daw:editor-interactive')[0].startTime")))
    } finally {
      await launched.quit()
    }
  }
})

const sorted = times.toSorted((a, b) => a - b)

console.log(JSON.stringify({ client, runs, medianMs: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0), minMs: Math.round(sorted[0] ?? 0), maxMs: Math.round(sorted.at(-1) ?? 0) }))

// The CDP socket keeps the event loop alive after the browser is gone.
process.exit(0)
