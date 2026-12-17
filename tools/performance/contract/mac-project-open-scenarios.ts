#!/usr/bin/env bun
// Packaged macOS check that the project loading dialog always closes. Each scenario opens a project from the dashboard of the
// packaged app and requires the dialog (data-project-loading) to be gone within 15 s; a dialog still up then is a stuck gate and
// its phase is recorded.
//   a  empty new project (created from the dashboard, then reopened)
//   b  project with one instrument track and one MIDI clip
//   c  30-track fixture, back to projects, open a different project, reopen the first (A -> B -> A)
//   d  30-track fixture, Play pressed the moment the dialog closes, back to projects while playing, open another project
//   e  the same project opened twice in a row
//   g  the dialog's Back to projects pressed while the 30-track fixture is still preparing, then another project, then the fixture again
//   f  two empty projects, which have the same track fingerprint, opened one after the other (E1 -> E2 -> E1)
// Usage: bun tools/performance/contract/mac-project-open-scenarios.ts --out <absolute file.json> [--only a,b,c,d,e,f,g]
// Build first: VST3_SDK_PATH=<sdk> bun run package (apps/desktop).
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { evaluate, type Cdp } from "../profile/cdp"
import { importFixture, waitUntil } from "./drive"
import { launch } from "./launch"
import { argumentValue, fixtures, root } from "./spec"

const out = argumentValue("--out", "")
const only = argumentValue("--only", "a,b,c,d,e,f,g").split(",")
const executable = Bun.env.PERF_MAC_APP ?? path.join(root, "apps/desktop/out/Crossplat DAW-darwin-arm64/Crossplat DAW.app/Contents/MacOS/Crossplat-DAW")
const fixture = fixtures["30-track"]
const closeLimitMs = 15_000

if (!path.isAbsolute(out)) throw new Error("--out must be an absolute file.")

const dialogSelector = "[role=dialog][data-project-loading]"
const openResultSchema = z.object({ closedMs: z.number().nullable(), dialogSeen: z.boolean(), stuckPhase: z.string().nullable(), playedMs: z.number().nullable() })

type OpenResult = z.infer<typeof openResultSchema> & { label: string }

const projectTitles = async (cdp: Cdp) => z.array(z.string()).parse(await evaluate(cdp, `[...document.querySelectorAll('button div[title]')].map((d)=>d.getAttribute('title'))`))

// A project row is a button on the landing page; inside an open editor the dashboard lists it with an Open button next to its title.
const rowTitle = (name: string) => `[...document.querySelectorAll('[title]')].find((e)=>e.getAttribute('title')===${JSON.stringify(name)} && (e.closest('button') || e.parentElement))`
const waitForRow = (cdp: Cdp, name: string) => waitUntil(cdp, `${rowTitle(name)} !== undefined`)

const openRow = (cdp: Cdp, name: string) => evaluate(cdp, `(()=>{
  const title = ${rowTitle(name)}
  if (!title) return false
  const landing = title.closest('button')
  let node = title
  while (!landing && node.parentElement && ![...node.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Open')) node = node.parentElement
  const open = landing ?? [...node.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Open')
  open?.click()
  return open !== undefined
})()`)

// The project list loads after the buttons render, so the imported fixture's row marks it loaded.
const toLanding = async (cdp: Cdp) => {
  await cdp.send("Page.navigate", { url: "daw://app/" })
  await waitUntil(cdp, "[...document.querySelectorAll('button')].some((e)=>e.textContent?.trim()==='New project')")
  await waitForRow(cdp, fixture.projectName)
}

// The in-app path of the dialog's "Back to projects" button, usable once the dialog has closed.
const backToProjects = async (cdp: Cdp, name: string) => {
  await evaluate(cdp, "(()=>{const url=new URL(location.href);url.searchParams.set('dashboard','projects');history.pushState(null,'',url);window.dispatchEvent(new PopStateEvent('popstate'));return true})()")
  await waitForRow(cdp, name)
}

// Ctrl+Shift+T adds an instrument track. The packaged app's native menu takes the key before the page does, so the page gets the event itself.
const addInstrumentTrack = (cdp: Cdp) => evaluate(cdp, "document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true, composed: true }))")

// Clicks the project row and watches the page itself, so no harness polling enters the timing. Closed means the dialog was up
// and is gone with the dashboard dismissed; a project whose dialog never showed counts once it is plain open and playable.
const openAndWait = async (cdp: Cdp, label: string, name: string, options: { pressPlay?: boolean } = {}): Promise<OpenResult> => {
  await evaluate(cdp, `(()=>{
    window.__observed?.disconnect()
    const seen = window.__open = { t0: performance.now(), dialogSeen: false, closedAt: null, pressAt: null, pauseAt: null }
    const check = () => {
      const dialog = document.querySelector(${JSON.stringify(dialogSelector)})
      const play = document.querySelector("button[aria-label='Play']")
      const dashboardOpen = new URL(location.href).searchParams.has('dashboard')

      if (dialog) seen.dialogSeen = true
      if (seen.closedAt === null && seen.dialogSeen && !dialog && !dashboardOpen) seen.closedAt = performance.now()
      if (${options.pressPlay === true} && seen.pressAt === null && seen.closedAt !== null && play && !play.disabled) { seen.pressAt = performance.now(); play.click() }
      if (seen.pressAt !== null && seen.pauseAt === null && document.querySelector("button[aria-label='Pause']")) seen.pauseAt = performance.now()
    }
    window.__observed = new MutationObserver(check)
    window.__observed.observe(document, { childList: true, subtree: true, attributes: true })
    return true
  })()`)

  if (!(await openRow(cdp, name))) throw new Error(`No project row named ${name}`)

  const settled = `(()=>{const o=window.__open;const dialog=document.querySelector(${JSON.stringify(dialogSelector)});const dashboardOpen=new URL(location.href).searchParams.has('dashboard');
    return (o.closedAt!==null && (!${options.pressPlay === true} || o.pauseAt!==null)) || (!o.dialogSeen && performance.now()-o.t0>3000 && !dialog && !dashboardOpen && document.querySelector("button[aria-label='Play']:not(:disabled), button[aria-label='Pause']")!==null)})()`

  const reached = await waitUntil(cdp, settled, closeLimitMs).then(() => true, () => false)

  return { label, ...openResultSchema.parse(await evaluate(cdp, `(()=>{const o=window.__open;const dialog=document.querySelector(${JSON.stringify(dialogSelector)});
    return { closedMs: ${reached} ? Math.round((o.closedAt ?? performance.now()) - o.t0) : null, dialogSeen: o.dialogSeen, stuckPhase: dialog ? dialog.getAttribute('data-phase') : null, playedMs: o.pressAt !== null && o.pauseAt !== null ? Math.round(o.pauseAt - o.pressAt) : null }})()`)) }
}

// Creates a project from the dashboard and returns the name of the row it adds. The first open is measured too.
const createProject = async (cdp: Cdp, label: string, record: (result: OpenResult) => void, build?: () => Promise<void>) => {
  await toLanding(cdp)
  const before = await projectTitles(cdp)
  await evaluate(cdp, `(()=>{window.__open={t0:performance.now(),dialogSeen:false,closedAt:null};const dialog=()=>document.querySelector(${JSON.stringify(dialogSelector)});new MutationObserver(()=>{const o=window.__open;if(dialog())o.dialogSeen=true;else if(o.dialogSeen&&o.closedAt===null)o.closedAt=performance.now()}).observe(document,{childList:true,subtree:true});return true})()`)

  // The New project button can render before its handler is attached; click until the editor mounts.
  while (!(await evaluate(cdp, `new URL(location.href).searchParams.get('projectId') !== null`))) {
    await evaluate(cdp, "[...document.querySelectorAll('button')].find((e)=>e.textContent?.trim()==='New project')?.click()")
    await Bun.sleep(250)
  }

  await waitUntil(cdp, `document.querySelector('[data-timeline-ruler="1"]') !== null`, 60_000)
  const created = await waitUntil(cdp, `!document.querySelector(${JSON.stringify(dialogSelector)})`, closeLimitMs).then(() => true, () => false)
  const o = z.object({ closedAt: z.number().nullable(), t0: z.number(), dialogSeen: z.boolean() }).parse(await evaluate(cdp, "window.__open"))
  record({ label: `${label}-create`, closedMs: created ? Math.round((o.closedAt ?? performance.now()) - o.t0) : null, dialogSeen: o.dialogSeen, stuckPhase: created ? null : await evaluate(cdp, `document.querySelector(${JSON.stringify(dialogSelector)})?.getAttribute('data-phase')`).then((v) => z.string().parse(v)), playedMs: null })
  await build?.()
  // No observable condition: the local write queue that persists the project is not exposed to the page.
  await Bun.sleep(3000)
  await toLanding(cdp)
  const after = await projectTitles(cdp)
  const name = after.find((title) => after.filter((t) => t === title).length > before.filter((t) => t === title).length)

  if (name === undefined) throw new Error(`${label}: the new project did not appear in the list.`)

  return name
}

const main = async () => {
  const launched = await launch({ executable, args: ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"], env: process.env, profilePrefix: "dawperf-mac-open-", profileArgument: (profile) => `--user-data-dir=${profile}` })
  const results: OpenResult[] = []
  const record = (result: OpenResult) => { results.push(result); console.log(JSON.stringify(result)) }

  try {
    const cdp = await launched.attachPage("daw://app/")
    await cdp.send("Page.enable")
    await importFixture(cdp, { archivePath: fixture.archive, tracks: fixture.tracks, clips: fixture.clips })
    const big = fixture.projectName

    const emptyName = only.includes("a") ? await createProject(cdp, "a", record) : undefined

    const midiName = only.some((s) => ["b", "c", "d", "g"].includes(s)) ? await createProject(cdp, "b", record, async () => {
      await addInstrumentTrack(cdp)
      // A new project starts with one audio track; the instrument track is the second.
      await waitUntil(cdp, `document.querySelectorAll('[data-timeline-track-lane]').length === 2`, 30_000)
      await evaluate(cdp, "[...document.querySelectorAll('[data-timeline-track-lane]')].at(-1).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 600, clientY: 120 }))")
      await waitUntil(cdp, "document.querySelector('[role=menu]') !== null", 10_000)
      await evaluate(cdp, `(()=>{const item=[...document.querySelectorAll('[role=menuitem]')].find((e)=>e.textContent?.includes('Add MIDI clip'));for(const type of ['pointerdown','pointerup','click'])item?.dispatchEvent(new PointerEvent(type,{bubbles:true,cancelable:true,pointerType:'mouse',button:0}));return item!==undefined})()`)
      await waitUntil(cdp, `document.querySelectorAll('[data-clip-title-bar]').length === 1`, 30_000)
    }) : undefined

    if (emptyName !== undefined) {
      await waitForRow(cdp, emptyName)
      record(await openAndWait(cdp, "a-open-empty", emptyName))
    }

    if (midiName !== undefined && only.includes("b")) {
      await toLanding(cdp)
      record(await openAndWait(cdp, "b-open-midi", midiName))
    }

    if (only.includes("c") && midiName !== undefined) {
      await toLanding(cdp)
      record(await openAndWait(cdp, "c-open-A", big))
      await backToProjects(cdp, midiName)
      record(await openAndWait(cdp, "c-open-B", midiName))
      await backToProjects(cdp, big)
      record(await openAndWait(cdp, "c-reopen-A", big))
    }

    if (only.includes("d") && midiName !== undefined) {
      await toLanding(cdp)
      record(await openAndWait(cdp, "d-open-A-and-play", big, { pressPlay: true }))
      await backToProjects(cdp, midiName)
      record(await openAndWait(cdp, "d-open-B-after-playing", midiName))
    }

    if (only.includes("e")) {
      await toLanding(cdp)
      record(await openAndWait(cdp, "e-open-1", big))
      await backToProjects(cdp, big)
      record(await openAndWait(cdp, "e-open-2", big))
    }

    if (only.includes("g") && midiName !== undefined) {
      // Leaving through the dialog's own button while the first project is still preparing, then opening others.
      await toLanding(cdp)
      await openRow(cdp, big)
      await waitUntil(cdp, `document.querySelector(${JSON.stringify(dialogSelector)}) !== null`, 10_000)
      await evaluate(cdp, `[...document.querySelectorAll('button')].find((b)=>b.textContent?.trim()==='Back to projects')?.click()`)
      await waitForRow(cdp, midiName)
      record(await openAndWait(cdp, "g-open-B-after-abandoning-A", midiName))
      await backToProjects(cdp, big)
      record(await openAndWait(cdp, "g-open-A-after-B", big))
    }

    if (only.includes("f")) {
      const first = await createProject(cdp, "f1", record)
      const second = await createProject(cdp, "f2", record)
      await toLanding(cdp)
      record(await openAndWait(cdp, "f-open-empty-1", first))
      await backToProjects(cdp, second)
      record(await openAndWait(cdp, "f-open-empty-2", second))
      await backToProjects(cdp, first)
      record(await openAndWait(cdp, "f-reopen-empty-1", first))
    }

    const stuck = results.filter((entry) => entry.closedMs === null)
    await writeFile(out, JSON.stringify({ app: executable, closeLimitMs, passed: stuck.length === 0, results }, null, 2))
    console.log(stuck.length === 0 ? "all scenarios closed the dialog" : `STUCK: ${stuck.map((entry) => `${entry.label}@${entry.stuckPhase}`).join(", ")}`)

    if (stuck.length > 0) process.exitCode = 1
  } finally {
    await launched.quit()
  }
}

await main()
