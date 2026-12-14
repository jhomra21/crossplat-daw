import { expect, test } from "bun:test"
import { gzipSync } from "node:zlib"
import path from "node:path"
import { z } from "zod"
import { agentBrowser } from "../../src/test-support/agent-browser"
import { budgetSchema } from "./bundle-report"
import { buildProduction, client, serveBuild } from "./production-build"

// The JavaScript a first visit downloads before a new project's timeline is on screen, measured in a real browser. A route split makes
// the static entry graph look small while the route chunks still load at startup, so the budget is on what the browser actually fetched.
// Run: AGENT_BROWSER_EXECUTABLE_PATH=/Applications/Helium.app/Contents/MacOS/Helium bun test tools/performance/first-open-js.browser.test.ts
const budget = budgetSchema.parse(await Bun.file(path.join(import.meta.dir, "bundle-budget.json")).json())

test("a first visit fetches no more JavaScript than the budget before the editor is ready", async () => {
  await buildProduction()
  const server = serveBuild()
  const run = agentBrowser(`first-open-${crypto.randomUUID()}`, { env: { AGENT_BROWSER_DEFAULT_TIMEOUT: "60000" }, timeoutMs: 90_000 })

  try {
    await run("open", server.url.href)
    await run("wait", "--fn", "[...document.querySelectorAll('button')].some((b)=>b.textContent?.trim()==='New project')")
    await run("eval", "[...document.querySelectorAll('button')].find((b)=>b.textContent?.trim()==='New project').click();1")
    await run("wait", "--fn", "document.querySelector('[data-timeline-ruler=\"1\"]')!==null")
    const names = z.array(z.string()).parse(JSON.parse(await run("eval", "performance.getEntriesByType('resource').map((entry)=>new URL(entry.name).pathname).filter((name)=>name.startsWith('/assets/')&&name.endsWith('.js'))")))

    const files = await Promise.all(names.map(async (name) => ({ name, gzipBytes: gzipSync(await Bun.file(path.join(client, name)).bytes()).byteLength })))
    const gzipBytes = files.reduce((sum, file) => sum + file.gzipBytes, 0)

    console.log(JSON.stringify({ firstOpenJs: { files: files.length, gzipBytes, largest: files.toSorted((a, b) => b.gzipBytes - a.gzipBytes).slice(0, 40) } }))
    expect(gzipBytes).toBeLessThanOrEqual(budget.maxFirstOpenJsGzipBytes)
  } finally {
    await server.stop(true)
    await run("close").catch(() => undefined)
  }
}, 180_000)
