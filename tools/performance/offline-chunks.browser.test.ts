import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { agentBrowser } from "../../src/test-support/agent-browser"

// Loads the production build once, then cuts the network (server stopped and the browser set offline) and drives every code path that
// can pull a lazy chunk: the editor, each built-in device panel, the MIDI editor and the export dialog. A chunk the service worker did
// not precache fails here. Run: AGENT_BROWSER_EXECUTABLE_PATH=/Applications/Helium.app/Contents/MacOS/Helium bun test tools/performance/offline-chunks.browser.test.ts
const root = path.resolve(import.meta.dir, "../..")
const client = path.join(root, "dist/client")

const audioEffects = ["Utility", "EQ", "Auto Filter", "Gate", "Compressor", "Saturator", "Limiter", "LoFi", "Chorus", "Flanger", "Phaser", "Tremolo", "Auto Pan", "Ensemble", "Delay", "Reverb", "Spectral", "Spectrum"]
const instruments = ["Synth", "Drum Rack", "Sampler", "Granular"]

const serveBuild = () => Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url)

    if (pathname === "/api/auth/get-session") return Response.json(null)

    if (pathname === "/api/convex-auth/token") return new Response('{"token":null}', { status: 401 })

    if (pathname.startsWith("/api/")) return new Response("Not found", { status: 404 })
    const file = Bun.file(path.join(client, pathname))

    if (pathname !== "/" && await file.exists()) return new Response(file)

    return new Response(Bun.file(path.join(client, "index.html")), { headers: { "content-type": "text/html" } })
  },
})

const leftBrowserRow = (label: string) => `[...document.querySelectorAll('[data-timeline-left-browser="1"] button')].find((b)=>b.textContent.trim()===${JSON.stringify(label)})`
const headerCount = "document.querySelectorAll('[data-effect-shell-header=\"true\"]').length"

test("the editor, every device panel, the MIDI editor and export open offline after the first load", async () => {
  const build = Bun.spawn(["bun", "run", "build"], { cwd: root, env: { ...process.env, NODE_ENV: "production" }, stdout: "ignore", stderr: "inherit" })
  expect(await build.exited).toBe(0)

  const assets = (await readdir(path.join(client, "assets"))).filter((name) => name.endsWith(".js") || name.endsWith(".css")).map((name) => `/assets/${name}`)
  const server = serveBuild()
  const run = agentBrowser(`offline-chunks-${crypto.randomUUID()}`, { env: { AGENT_BROWSER_DEFAULT_TIMEOUT: "60000" }, timeoutMs: 90_000 })
  const until = (expression: string) => run("wait", "--fn", expression)
  const evaluate = async (expression: string) => JSON.parse(await run("eval", `(async()=>(${expression}))()`))

  try {
    await run("open", server.url.href)
    await until("[...document.querySelectorAll('button')].some((b)=>b.textContent?.trim()==='New project')")
    // The service worker is active once install, and with it the precache, has finished.
    await until("navigator.serviceWorker.ready.then(()=>true)")
    const uncached = z.array(z.string()).parse(await evaluate(`Promise.all(${JSON.stringify(assets)}.map(async (url)=>(await caches.match(url,{ignoreSearch:true}))?null:url)).then((urls)=>urls.filter(Boolean))`))
    expect(uncached).toEqual([])

    await server.stop(true)
    await run("set", "offline", "on")
    await run("reload")
    await until("[...document.querySelectorAll('button')].some((b)=>b.textContent?.trim()==='New project')")
    await run("eval", "window.__loadErrors=[];addEventListener('error',(e)=>__loadErrors.push(String(e.message)));addEventListener('unhandledrejection',(e)=>__loadErrors.push(String(e.reason)));1")

    await run("eval", "[...document.querySelectorAll('button')].find((b)=>b.textContent?.trim()==='New project').click();1")
    await until("document.querySelector('[data-timeline-ruler=\"1\"]')!==null")

    // The master track is selected in a new project, so the effects land on its chain.
    await run("eval", `${leftBrowserRow("Effects")}.click();1`)

    for (const [index, effect] of audioEffects.entries()) {
      await run("eval", `${leftBrowserRow(effect)}.click();1`)
      await until(`${headerCount}===${index + 1}`)
    }

    await run("eval", `${leftBrowserRow("MIDI Instruments")}.click();1`)

    for (const instrument of instruments) {
      await run("eval", `${leftBrowserRow(instrument)}.click();1`)
      await until(`[...document.querySelectorAll('[data-effect-shell-header="true"]')].some((h)=>h.textContent.includes(${JSON.stringify(instrument)}))`)
    }

    // The selected track is the Granular instrument track, the one MIDI effect goes on it.
    await run("eval", `${leftBrowserRow("Effects")}.click();1`)
    await run("eval", `${leftBrowserRow("Arpeggiator")}.click();1`)
    await until("[...document.querySelectorAll('[data-effect-shell-header=\"true\"]')].some((h)=>h.textContent.includes('Arpeggiator'))")

    // Opening a MIDI clip mounts the MIDI editor.
    await run("eval", "document.querySelector('[title$=\" Clip\"]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true}));1")
    await until("document.querySelector('.absolute.inset-0.grid > .relative')!==null")

    await run("press", "Meta+Shift+e")
    await until("document.body.innerText.includes('Export Audio')")
    await run("eval", "[...document.querySelectorAll('[role=dialog] button')].find((b)=>b.textContent.trim()==='Close')?.click();1")

    // Every lazy chunk resolves from the cache, whichever path reaches it.
    const failed = z.array(z.string()).parse(await evaluate(`Promise.all(${JSON.stringify(assets)}.map(async (url)=>(await fetch(url)).ok?null:url)).then((urls)=>urls.filter(Boolean))`))
    expect(failed).toEqual([])

    expect(await evaluate("document.body.innerText.includes('Connection needed')||document.body.innerText.includes('Something went wrong')")).toBe(false)
    expect(z.array(z.string()).parse(await evaluate("window.__loadErrors"))).toEqual([])
  } finally {
    await server.stop(true)
    await run("close").catch(() => undefined)
  }
}, 300_000)
