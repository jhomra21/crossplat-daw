#!/usr/bin/env bun
// Packaged campaign for Duplicate Track with a real VST3 (ValhallaSupermassive): duplicate a track that holds the plug-in while its editor is open,
// with a live changed state, check the copy's parameters, state artifact and audio, edit the copy, Undo and Redo twice, then save and cold-restart.
// Needs a freshly packaged unsigned app (cd apps/desktop && bun run package), the control CLI (packages/control-cli: bun run build) and the real
// plug-in at /Library/Audio/Plug-Ins/VST3. Environment: DAW_DUP_OUT (evidence directory, default /tmp/track-duplicate-vst3).
// How Duplicate Track could fail with a plug-in, and the step that catches it
// - Duplicate is refused or fails while the editor is open, or the plug-in reports no state (the state path would pass vacuously)
//                                                                    -> 1-duplicate-with-editor-open-carries-latest-state
// - the copy has no plug-in, or another one                          -> 2-copy-has-its-own-plugin
// - the copy keeps stale state / the original's artifact is shared   -> 3-copy-state-is-the-live-state-in-its-own-artifact
// - parameters differ                                                -> 4-copy-parameters-equal-the-original
// - the copy loses a parameter that only the saved state holds       -> 5-copy-processes-audio (the original has no override for Mix)
// - editing the copy changes the original                            -> 6-editing-the-copy-leaves-the-original
// - Undo leaves the plug-in or deletes the original's artifact       -> 7-undo-redo-twice
// - the plug-ins or their state do not survive a restart             -> 8-cold-restart
// - Duplicate cannot read an editor's state when nothing is playing  -> 9-duplicate-with-editor-open-and-no-playback (before any Play in that launch)
// - a project saved before state support never saves state / the correction writes more or adds history -> 10-old-project-manifest-upgrades-without-history
// - the corrected row still saves no state after an edit              -> 11-edit-after-upgrade-saves-state
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { openSync } from "node:fs"
import { appendFile, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { controlApprovalResultSchemaV1, controlCommitResultSchemaV1, controlPreviewResultSchemaV1, projectSnapshotSchemaV2 } from "@daw-browser/control"
import { readWav } from "./ae08-wav"
import { cleanupOwnedRunDirectory, createPrivateRunDirectory } from "../performance/30-track/electron"
import { ownedV3CdpEndpoint } from "../performance/30-track/v3-import-acceptance"

const root = path.resolve(import.meta.dir, "../..")
const executable = path.join(root, "apps/desktop/out/Crossplat DAW-darwin-arm64/Crossplat DAW.app/Contents/MacOS/Crossplat-DAW")
const out = process.env.DAW_DUP_OUT ?? "/tmp/track-duplicate-vst3"
const deadline = Date.now() + 40 * 60_000

type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

type Cdp = { call: (method: string, params?: { [key: string]: Json }) => Promise<Json>; close: () => void }

type Step = { step: string; pass: boolean; metrics: Record<string, Json> }

const steps: Step[] = []

const log = async (message: string) => { const line = `[${new Date().toISOString()}] ${message}`; console.log(line); await appendFile(path.join(out, "harness.log"), `${line}\n`) }

const record = async (step: string, pass: boolean, metrics: Record<string, Json>) => { steps.push({ step, pass, metrics }); await log(`${pass ? "PASS" : "FAIL"} ${step} ${JSON.stringify(metrics).slice(0, 700)}`) }
const remaining = (fallback: number) => Math.max(1, Math.min(fallback, deadline - Date.now()))

const withTimeout = async <T>(promise: Promise<T>, ms: number, label: string) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`Timed out at "${label}" after ${ms} ms`)), ms) })

  try { return await Promise.race([promise, timeout]) } finally { if (timer) clearTimeout(timer) }
}

const waitFor = async (condition: () => Promise<boolean>, timeoutMs: number, label: string) => {
  const limit = Math.min(Date.now() + timeoutMs, deadline)

  while (Date.now() < limit) { if (await condition()) return; await Bun.sleep(250) }

  throw new Error(`Timed out waiting for ${label}`)
}

const command = async (profile: string, args: string[], input?: Json) => {
  const label = `daw-control ${args.join(" ")}`

  const child = Bun.spawn(["bun", path.join(root, "packages/control-cli/dist/daw-control.js"), ...args], {
    cwd: root, env: { ...process.env, DAW_DESKTOP_USER_DATA: profile, DAW_CONTROL_AUTH_PATH: path.join(profile, "control-auth.json") },
    stdout: "pipe", stderr: "pipe", stdin: input === undefined ? "ignore" : "pipe",
  })

  if (input !== undefined && child.stdin) { child.stdin.write(`${JSON.stringify(input)}\n`); child.stdin.end() }

  const finished = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])

  try {
    const [stdout, stderr, exitCode] = await withTimeout(finished, remaining(90_000), label)

    if (exitCode !== 0) throw new Error(`${label} failed: ${stderr.slice(0, 700)}`)

    return z.object({ data: z.json() }).passthrough().parse(JSON.parse(stdout)).data
  } catch (error) { child.kill("SIGKILL"); throw error }
}

const cdpConnect = (endpoint: string, targetId: string) => new Promise<Cdp>((resolve, reject) => {
  const socket = new WebSocket(endpoint)
  let sequence = 1
  let sessionId = ""
  const pending = new Map<number, { resolve: (value: Json) => void; reject: (error: Error) => void }>()
  const connectTimer = setTimeout(() => { socket.close(); reject(new Error("CDP connect timed out")) }, remaining(15_000))

  socket.addEventListener("open", () => { const id = sequence++; pending.set(id, { resolve: () => undefined, reject }); socket.send(JSON.stringify({ id, method: "Target.attachToTarget", params: { targetId, flatten: true } })) })
  socket.addEventListener("message", (message) => {
    const parsed = z.object({ id: z.number().optional(), result: z.json().optional(), method: z.string().optional(), params: z.json().optional(), error: z.object({ message: z.string().optional() }).optional() }).passthrough().parse(JSON.parse(String(message.data)))

    if (parsed.id === undefined) {
      if (parsed.method === "Runtime.consoleAPICalled" && z.object({ type: z.string() }).passthrough().safeParse(parsed.params).data?.type === "error") void log(`renderer console.error: ${JSON.stringify(parsed.params).slice(0, 1500)}`)

      if (parsed.method === "Runtime.exceptionThrown") void log(`renderer exception: ${JSON.stringify(parsed.params).slice(0, 600)}`)

      return
    }

    const request = pending.get(parsed.id)

    if (!request) return
    pending.delete(parsed.id)

    if (parsed.error) {
      request.reject(new Error(parsed.error.message ?? "CDP request failed"))

      return
    }

    if (!sessionId) {
      sessionId = z.object({ sessionId: z.string() }).parse(parsed.result).sessionId
      socket.send(JSON.stringify({ id: sequence++, method: "Page.enable", sessionId }))
      socket.send(JSON.stringify({ id: sequence++, method: "Runtime.enable", sessionId }))
      clearTimeout(connectTimer)
      resolve({
        call: (method, params = {}) => withTimeout(new Promise<Json>((done, fail) => { const callId = sequence++; pending.set(callId, { resolve: done, reject: fail }); socket.send(JSON.stringify({ id: callId, method, params, sessionId })) }), remaining(60_000), `CDP ${method}`),
        close: () => socket.close(),
      })

      return
    }

    request.resolve(parsed.result ?? null)
  })
  socket.addEventListener("error", () => reject(new Error("CDP connection failed")))
})

const evaluate = async (cdp: Cdp, expression: string) => {
  const parsed = z.object({ result: z.object({ value: z.json().optional() }).passthrough(), exceptionDetails: z.object({ text: z.string().optional(), exception: z.object({ description: z.string().optional() }).passthrough().optional() }).passthrough().optional() }).passthrough().parse(await cdp.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }))

  if (parsed.exceptionDetails) throw new Error(`Renderer evaluation failed: ${parsed.exceptionDetails.exception?.description ?? parsed.exceptionDetails.text ?? expression}`)

  return parsed.result.value ?? null
}

const screenshot = async (cdp: Cdp, name: string) => {
  const response = z.object({ data: z.string() }).parse(await cdp.call("Page.captureScreenshot", { format: "png", fromSurface: true }))
  await writeFile(path.join(out, name), Buffer.from(response.data, "base64"))
  await log(`screenshot ${name}`)
}

// Real key events, so the product's own shortcut handler sees them.
const pressKey = async (cdp: Cdp, key: string, code: string, keyCode: number, modifiers = 0) => {
  await cdp.call("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode, modifiers })
  await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, modifiers })
}

const modifier = { ctrl: 2, meta: 4 }

type App = { cdp: Cdp; profile: string; quit: () => Promise<void>; runDirectory: string }

const launchApp = async (existing?: { runDirectory: string }): Promise<App> => {
  const runDirectory = existing?.runDirectory ?? await createPrivateRunDirectory("/tmp")
  const profile = path.join(runDirectory, "profile")
  await mkdir(profile, { recursive: true, mode: 0o700 })

  // The main process's own console output (preflight and host defects), one file per launch, next to the results.
  const mainLog = openSync(path.join(out, `main-process-${Date.now()}.log`), "a")

  const app = spawn(executable, ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", `--user-data-dir=${profile}`], {
    cwd: root, detached: true, stdio: ["ignore", mainLog, mainLog], env: { ...process.env, DAW_DESKTOP_USER_DATA: profile },
  })

  if (!app.pid) throw new Error("Packaged app did not start")
  const closed = new Promise<void>((resolve) => app.once("close", () => resolve()))
  let owned: { endpoint: string; targetId: string } | undefined
  const limit = Date.now() + 60_000

  while (!owned && Date.now() < limit) {
    try {
      const endpoint = (await ownedV3CdpEndpoint(profile, app.pid, executable)).endpoint
      const list = await (await fetch(endpoint.replace("ws://", "http://").replace(/\/devtools\/browser\/.*$/, "/json/list"))).json()
      const targetId = z.array(z.object({ id: z.string(), type: z.string(), url: z.string() }).passthrough()).parse(list).find((item) => item.type === "page" && item.url.startsWith("daw://app/"))?.id

      if (targetId) owned = { endpoint, targetId }
    } catch { /* the app is still starting */ }

    if (!owned) await Bun.sleep(250)
  }

  if (!owned) throw new Error("Packaged renderer/CDP endpoint did not become ready")
  const cdp = await cdpConnect(owned.endpoint, owned.targetId)

  return {
    cdp, profile, runDirectory,
    quit: async () => {
      await cdp.call("Runtime.evaluate", { expression: "window.close()", returnByValue: true }).catch(() => undefined)
      cdp.close()
      await Promise.race([closed, Bun.sleep(20_000)])

      if (app.exitCode === null && app.signalCode === null) { app.kill("SIGTERM"); await Promise.race([closed, Bun.sleep(5_000)]) }
    },
  }
}

const mutate = async (profile: string, projectId: string, actions: Json[]) => {
  const snapshot = projectSnapshotSchemaV2.parse(await command(profile, ["snapshot-v2", projectId, "--target", "host"]))
  const request = { version: "v1", projectId, expectedRevision: snapshot.project.revision, actions }
  const preview = controlPreviewResultSchemaV1.parse(await command(profile, ["preview", "--request", "-", "--target", "host"], request))
  const approval = preview.approval?.required ? controlApprovalResultSchemaV1.parse(await command(profile, ["approval", "--request", "-", "--target", "host"], request)).approvalToken : undefined
  const commit = { ...request, idempotencyKey: `dup-campaign-${randomUUID()}` }

  return controlCommitResultSchemaV1.parse(await command(profile, ["commit", "--request", "-", "--target", "host"], approval ? { ...commit, approvalToken: approval } : commit))
}

const snapshotOf = async (profile: string, projectId: string) => projectSnapshotSchemaV2.parse(await command(profile, ["snapshot-v2", projectId, "--target", "host"]))
const trackSelector = (index: number, name: string) => `button[aria-label="Select track ${index + 1}: ${name}"]`

const selectTrack = async (cdp: Cdp, index: number, name: string) => {
  await waitFor(async () => (await evaluate(cdp, `Boolean(document.querySelector(${JSON.stringify(trackSelector(index, name))}))`)) === true, 30_000, `track selector ${name}`)
  await evaluate(cdp, `document.querySelector(${JSON.stringify(trackSelector(index, name))}).click()`)
}

const reload = async (cdp: Cdp) => {
  await evaluate(cdp, "location.reload()").catch(() => undefined)
  await Bun.sleep(2_500)
  await waitFor(async () => (await evaluate(cdp, `Boolean(document.querySelector('[data-timeline-ruler="1"]'))`).catch(() => false)) === true, 60_000, "timeline after reload")
}

// The trust acknowledgement, catalog scan and insertion run through the product's own UI, as in track-freeze-packaged.ts.
const insertValhalla = async (cdp: Cdp, trackIndex: number, trackName: string) => {
  const browser = `[data-timeline-left-browser="1"]`
  await evaluate(cdp, `(()=>{const url=new URL(location.href);url.searchParams.set('dashboard','plugins');history.pushState(null,'',url);window.dispatchEvent(new PopStateEvent('popstate'));return true})()`)
  await waitFor(async () => (await evaluate(cdp, `Boolean(document.body.textContent?.includes('VST3 Plug-ins'))`)) === true, 30_000, "plug-ins dashboard")
  await evaluate(cdp, `(()=>{const input=document.querySelector('input[type=checkbox]');if(!(input instanceof HTMLInputElement))throw new Error('Trust acknowledgement unavailable');if(!input.checked)input.click();return true})()`)
  await waitFor(async () => (await evaluate(cdp, `(()=>{const row=[...document.querySelectorAll('[role="dialog"] *')].find(e=>e.textContent?.trim()==='Catalog scan');return Boolean(row?.parentElement?.textContent?.match(/[1-9]\\d* VST3 bundles? discovered/))})()`)) === true, 90_000, "catalog scan")
  await pressKey(cdp, "Escape", "Escape", 27)
  await waitFor(async () => (await evaluate(cdp, `Boolean(document.querySelector('${browser}'))`)) === true, 30_000, "timeline after dashboard")
  await selectTrack(cdp, trackIndex, trackName)
  await evaluate(cdp, `document.querySelector(${JSON.stringify(`${browser} > div:first-child button:nth-child(2)`)}).click()`)
  await reload(cdp)
  await waitFor(async () => (await evaluate(cdp, `document.querySelector(${JSON.stringify(`${browser} input[type="search"]`)})?.getAttribute('placeholder')==='Search effects'`)) === true, 60_000, "effects browser")
  await selectTrack(cdp, trackIndex, trackName)
  const entry = `[...document.querySelectorAll('${browser} button')].find(b=>b.textContent?.trim()==='ValhallaSupermassive')`
  await waitFor(async () => (await evaluate(cdp, `(()=>{const b=${entry};return Boolean(b&&!b.disabled)})()`)) === true, 90_000, "ValhallaSupermassive enabled in the effects browser")
  await evaluate(cdp, `${entry}.click()`)
  await waitFor(async () => (await evaluate(cdp, `Boolean(document.querySelector('[data-external-effect-id]'))`)) === true, 60_000, "ValhallaSupermassive device card")
}

// The stored rows, read the way a reload would.
const storedSchema = z.object({
  processors: z.array(z.object({ instanceId: z.string(), targetId: z.string(), index: z.number(), supportsState: z.boolean(), parameterOverrides: z.record(z.string(), z.number()), stateArtifactId: z.string().nullable(), stateSha256: z.string().nullable() })),
  artifacts: z.array(z.object({ id: z.string(), sha256: z.string(), byteLength: z.number() })),
  automation: z.array(z.object({ parameterId: z.string(), effectInstanceId: z.string().nullable(), trackId: z.string().nullable() })),
  tracks: z.array(z.object({ id: z.string(), name: z.string(), index: z.number() })),
})

type Stored = z.infer<typeof storedSchema>

const readStored = async (cdp: Cdp, projectId: string): Promise<Stored> => storedSchema.parse(JSON.parse(String(await evaluate(cdp, `(async()=>{
  const database=await new Promise((resolve,reject)=>{const open=indexedDB.open('daw-browser-project-'+${JSON.stringify(projectId)});open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error)});
  const all=(name)=>new Promise((resolve,reject)=>{const request=database.transaction(name).objectStore(name).getAll();request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)});
  const entities=await all('entities');const artifacts=await all('externalPluginArtifacts');database.close();
  const json=(row)=>typeof row.value==='string'?JSON.parse(row.value):row.value;
  return JSON.stringify({
    processors:entities.filter(r=>r.kind==='external-plugin').map(json).map(p=>({instanceId:p.instanceId,targetId:p.targetId,index:p.index,supportsState:p.manifest?.supportsState===true,parameterOverrides:p.parameterOverrides,stateArtifactId:(p.state??p.launchReference?.state)?.artifactId??null,stateSha256:(p.state??p.launchReference?.state)?.sha256??null})),
    artifacts:artifacts.map(a=>({id:a.id,sha256:a.sha256,byteLength:a.byteLength})),
    automation:entities.filter(r=>r.kind==='automation').map(json).map(e=>({parameterId:e.parameterId,effectInstanceId:e.target?.effectInstanceId??null,trackId:e.target?.trackId??null})),
    tracks:entities.filter(r=>r.kind==='track').map(json).map(t=>({id:t.id??t.trackId,name:t.name,index:t.index})),
  });
})()`))))

// Removes one parameter override from the stored row, so the saved state is the only place that holds the value.
const stripOverride = async (cdp: Cdp, projectId: string, instanceId: string, parameterId: number) => {
  const stripped = await evaluate(cdp, `(async()=>{
    const database=await new Promise((resolve,reject)=>{const open=indexedDB.open('daw-browser-project-'+${JSON.stringify(projectId)});open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error)});
    const done=await new Promise((resolve,reject)=>{
      const transaction=database.transaction('entities','readwrite');const request=transaction.objectStore('entities').openCursor();let changed=false;
      request.onsuccess=()=>{const cursor=request.result;if(!cursor)return;const row=cursor.value;
        if(row.kind==='external-plugin'){const text=typeof row.value==='string';const value=text?JSON.parse(row.value):row.value;
          if(value.instanceId===${JSON.stringify(instanceId)}&&String(${parameterId}) in value.parameterOverrides){delete value.parameterOverrides[String(${parameterId})];cursor.update({...row,value:text?JSON.stringify(value):value});changed=true}}
        cursor.continue()};
      transaction.oncomplete=()=>resolve(changed);transaction.onerror=()=>reject(transaction.error)});
    database.close();return done})()`)

  if (stripped !== true) throw new Error("The stored plug-in row has no override to remove")
}

// Rows as an older version stored them: the plug-in's state support unknown (false) and no saved state.
const downgradeRows = async (cdp: Cdp, projectId: string) => {
  const changed = await evaluate(cdp, `(async()=>{
    const database=await new Promise((resolve,reject)=>{const open=indexedDB.open('daw-browser-project-'+${JSON.stringify(projectId)});open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error)});
    const count=await new Promise((resolve,reject)=>{
      const transaction=database.transaction('entities','readwrite');const request=transaction.objectStore('entities').openCursor();let rows=0;
      request.onsuccess=()=>{const cursor=request.result;if(!cursor)return;const row=cursor.value;
        if(row.kind==='external-plugin'){const text=typeof row.value==='string';const value=text?JSON.parse(row.value):row.value;
          value.manifest.supportsState=false;delete value.state;if(value.launchReference){delete value.launchReference.state;delete value.launchReference.stateHash}
          cursor.update({...row,value:text?JSON.stringify(value):value});rows++}
        cursor.continue()};
      transaction.oncomplete=()=>resolve(rows);transaction.onerror=()=>reject(transaction.error)});
    database.close();return count})()`)

  if (changed !== 3) throw new Error(`Expected to downgrade 3 stored plug-in rows, changed ${String(changed)}`)
}

// The raw stored plug-in rows (sorted) and the history store, to prove what a write changed and what it left alone.
const rawStoreSchema = z.object({ rows: z.array(z.record(z.string(), z.json())), history: z.string() })

const readRaw = async (cdp: Cdp, projectId: string) => rawStoreSchema.parse(JSON.parse(String(await evaluate(cdp, `(async()=>{
  const database=await new Promise((resolve,reject)=>{const open=indexedDB.open('daw-browser-project-'+${JSON.stringify(projectId)});open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error)});
  const all=(name)=>new Promise((resolve,reject)=>{const request=database.transaction(name).objectStore(name).getAll();request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)});
  const entities=await all('entities');const history=await all('history');database.close();
  const json=(row)=>typeof row.value==='string'?JSON.parse(row.value):row.value;
  return JSON.stringify({rows:entities.filter(r=>r.kind==='external-plugin').map(json).sort((a,b)=>a.instanceId<b.instanceId?-1:1),history:JSON.stringify(history)});
})()`))))

const exportRms = async (profile: string, file: string, endSec: number) => {
  const request = { mode: "mixdown", format: "wav", destination: { kind: "file", path: file }, range: { mode: "custom", startSec: 0, endSec }, render: { sampleRate: 48000, channels: 2, normalization: { mode: "none" }, tail: { mode: "none" } }, encoding: { wav: { codec: "pcm-f32", dither: "none" } } }
  const job = z.record(z.string(), z.json()).parse(await command(profile, ["host", "export", "--request", "-"], request))
  const jobId = z.string().parse(job.jobId)
  const status = async () => z.object({ status: z.json().optional(), job: z.object({ id: z.string() }).passthrough().optional() }).passthrough().parse(await command(profile, ["host", "export-status"]))
  await waitFor(async () => {
    const s = await status()

    return s.job?.id === jobId && ["completed", "failed", "canceled"].includes(String(s.status))
  }, 300_000, `export ${path.basename(file)}`)
  const final = await status()

  if (final.status !== "completed") throw new Error(`Native export did not complete: ${JSON.stringify(final)}`)
  const pcm = await readWav(file)
  let square = 0
  let peak = 0

  for (const sample of pcm.samples) { square += sample * sample; peak = Math.max(peak, Math.abs(sample)) }

  return { rms: Math.sqrt(square / Math.max(1, pcm.samples.length)), peak }
}

const paramIds = { mix: 48, feedback: 54, density: 55 }
const same = (left: Json | undefined, right: Json | undefined) => JSON.stringify(left) === JSON.stringify(right)

const instancesOf = async (profile: string, projectId: string) => z.object({ instances: z.array(z.object({ instanceId: z.string() }).passthrough()) }).passthrough().parse(await command(profile, ["host", "vst-instances", projectId])).instances

const pressUndo = (cdp: Cdp) => pressKey(cdp, "z", "KeyZ", 90, modifier.ctrl)
const pressRedo = (cdp: Cdp) => pressKey(cdp, "z", "KeyZ", 90, modifier.ctrl | 8)

const main = async () => {
  await mkdir(out, { recursive: true })
  const leadName = "Dup Lead"
  const app = await launchApp()
  let current = app
  let projectId = ""
  let projectUrl = ""

  try {
    const { cdp, profile } = current
    await waitFor(async () => (await evaluate(cdp, `[...document.querySelectorAll('button')].some(b=>b.textContent?.trim()==='New project')`)) === true, 90_000, "project dashboard")
    let lastClick = 0

    await waitFor(async () => {
      const state = await evaluate(cdp, `document.querySelector('[data-timeline-ruler="1"]')&&new URL(location.href).searchParams.get('projectId')?'ready':document.body.innerText.includes('This local project could not be created.')?'failed':'idle'`)

      if (state === "ready") return true

      // A click right after first paint can be dropped, so an idle dashboard is clicked again.
      if (Date.now() - lastClick > (state === "failed" ? 2_000 : 8_000)) { lastClick = Date.now(); await evaluate(cdp, `([...document.querySelectorAll('button')].find(b=>b.textContent?.trim()==='New project'))?.click()`) }

      return false
    }, 90_000, "new project")
    projectUrl = String(await evaluate(cdp, "location.href"))
    projectId = z.string().parse(new URL(projectUrl).searchParams.get("projectId"))

    const leadRef = `lead-${randomUUID()}`
    const phrase = [60, 64, 67, 72].map((pitch, index) => ({ id: `n${index}`, beat: index, length: 0.75, pitch, velocity: 0.9 }))

    await mutate(profile, projectId, [
      { kind: "track.create", clientRef: leadRef, name: leadName, trackKind: "instrument" },
      { kind: "instrument.set", target: { kind: "track", track: { source: "client", clientRef: leadRef } }, instrumentKind: "synth" },
      { kind: "clip.midi.create", clientRef: `clip-${randomUUID()}`, track: { source: "client", clientRef: leadRef }, name: "Phrase", startSec: 0, duration: 4, wave: "sawtooth", notes: phrase },
    ])
    await reload(cdp)
    const trackIndex = (await snapshotOf(profile, projectId)).tracks.findIndex((track) => track.name === leadName)
    await insertValhalla(cdp, trackIndex, leadName)

    const afterInsert = await snapshotOf(profile, projectId)
    const lead = afterInsert.tracks.find((track) => track.name === leadName)
    const processor = afterInsert.processors.find((entry) => entry.processor.kind === "external-vst3" && "trackId" in entry.target && entry.target.trackId === lead?.id)

    if (!lead || !processor) throw new Error("ValhallaSupermassive is not on the lead track")
    const original = (await readStored(cdp, projectId)).processors[0]

    if (!original) throw new Error("No stored plug-in row")
    await log(`original instance ${original.instanceId}`)

    // Inserting opens the plug-in's editor.
    await waitFor(async () => (await evaluate(cdp, `Boolean([...document.querySelectorAll('[data-external-effect-id] button')].find(b=>b.textContent?.trim()==='Close UI'))`)) === true, 90_000, "editor open")
    await screenshot(cdp, "00-editor-open.png")

    const closeEditor = async () => {
      await evaluate(cdp, `[...document.querySelectorAll('[data-external-effect-id] button')].find(b=>b.textContent?.trim()==='Close UI').click()`)
      await waitFor(async () => (await evaluate(cdp, `![...document.querySelectorAll('[data-external-effect-id] button')].some(b=>b.textContent?.trim()==='Close UI')`)) === true, 30_000, "editor closed")
    }

    // The original alone at the plug-in's defaults, as the control for the state-only parameter below.
    await closeEditor()
    const defaultAudio = await exportRms(profile, path.join(out, "original-default.wav"), 6)

    // Play so a native session holds the plug-in, reopen its editor, and change its parameters: the saved state predates them.
    await command(profile, ["host", "play"])
    await Bun.sleep(2_000)
    await evaluate(cdp, `[...document.querySelectorAll('[data-external-effect-id] button')].find(b=>b.textContent?.trim()==='Open UI').click()`)
    await waitFor(async () => (await evaluate(cdp, `Boolean([...document.querySelectorAll('[data-external-effect-id] button')].find(b=>b.textContent?.trim()==='Close UI'))`)) === true, 90_000, "editor reopened")
    const before = await readStored(cdp, projectId)
    await mutate(profile, projectId, [{ kind: "external-plugin.parameters.set", target: { kind: "track", track: { source: "persisted", id: lead.id } }, processor: { source: "persisted", id: processor.id }, changes: [{ parameterId: paramIds.mix, normalizedValue: 0.8 }, { parameterId: paramIds.feedback, normalizedValue: 0.85 }, { parameterId: paramIds.density, normalizedValue: 0.7 }] }])
    await Bun.sleep(1_000)
    await stripOverride(cdp, projectId, original.instanceId, paramIds.mix)
    await screenshot(cdp, "01-before-duplicate.png")

    // Duplicate with the editor still open.
    await selectTrack(cdp, trackIndex, leadName)
    await pressKey(cdp, "d", "KeyD", 68, modifier.ctrl)
    await waitFor(async () => (await readStored(cdp, projectId)).processors.length === 2, 60_000, "copy plug-in row")
    const editorStillOpen = await evaluate(cdp, `Boolean([...document.querySelectorAll('[data-external-effect-id] button')].find(b=>b.textContent?.trim()==='Close UI'))`)
    await Bun.sleep(1_500)
    await screenshot(cdp, "02-after-duplicate.png")
    await command(profile, ["host", "stop"]).catch(() => undefined)

    if (editorStillOpen === true) await closeEditor().catch(() => undefined)
    const after = await readStored(cdp, projectId)
    const originalRow = after.processors.find((row) => row.instanceId === original.instanceId)
    const copyRow = after.processors.find((row) => row.instanceId !== original.instanceId)
    const copyTrack = after.tracks.find((track) => track.id === copyRow?.targetId)
    await writeFile(path.join(out, "stored-after-duplicate.json"), JSON.stringify({ before, after }, null, 2))

    const baselineSha = before.processors[0]?.stateSha256 ?? null
    await record("1-duplicate-with-editor-open-carries-latest-state", after.processors.length === 2 && after.processors.every((row) => row.supportsState) && baselineSha !== null && Boolean(originalRow?.stateSha256) && originalRow?.stateSha256 !== baselineSha, { editorWasOpen: true, supportsState: after.processors.map((row) => row.supportsState), baselineSha, savedAfter: originalRow?.stateSha256 ?? null })
    await record("2-copy-has-its-own-plugin", Boolean(originalRow && copyRow && copyTrack && copyRow.targetId !== original.targetId && copyTrack.name === `${leadName} 2` && copyRow.index === originalRow.index), { originalTrack: original.targetId, copyTrack: copyRow?.targetId ?? null, copyName: copyTrack?.name ?? null, copyInstance: copyRow?.instanceId ?? null })
    const originalArtifact = after.artifacts.find((artifact) => artifact.id === originalRow?.stateArtifactId)
    const copyArtifact = after.artifacts.find((artifact) => artifact.id === copyRow?.stateArtifactId)
    await record("3-copy-state-is-the-live-state-in-its-own-artifact", originalRow?.supportsState === true && Boolean(originalArtifact && copyArtifact && originalArtifact.id !== copyArtifact.id && originalArtifact.sha256 === copyArtifact.sha256 && originalArtifact.sha256 !== before.processors[0]?.stateSha256), { supportsState: originalRow?.supportsState ?? null, savedBefore: before.processors[0]?.stateSha256 ?? null, originalAfter: originalArtifact?.sha256 ?? null, copy: copyArtifact?.sha256 ?? null, bytes: copyArtifact?.byteLength ?? null, distinctArtifacts: originalArtifact?.id !== copyArtifact?.id })
    const paramsEqual = same(originalRow?.parameterOverrides, copyRow?.parameterOverrides) && Object.keys(copyRow?.parameterOverrides ?? {}).length >= 2 && !(String(paramIds.mix) in (copyRow?.parameterOverrides ?? {}))
    await record("4-copy-parameters-equal-the-original", paramsEqual, { original: originalRow?.parameterOverrides ?? null, copy: copyRow?.parameterOverrides ?? null })

    if (!copyRow || !originalRow || !copyTrack) throw new Error("The copy is missing")

    // Undo / Redo twice, straight after the duplicate: it is then the last entry of the Ctrl+Z stack.
    await selectTrack(cdp, trackIndex, leadName)
    const cycles: Json[] = []
    let cyclesPass = true

    for (const round of [1, 2]) {
      await pressUndo(cdp)
      await waitFor(async () => (await readStored(cdp, projectId)).processors.length === 1, 30_000, `undo ${round}`)
      const undone = await readStored(cdp, projectId)
      const survivor = undone.processors[0]
      const survivorArtifact = undone.artifacts.find((artifact) => artifact.id === survivor?.stateArtifactId)
      const undoOk = survivor?.instanceId === original.instanceId && Boolean(survivorArtifact) && !undone.artifacts.some((artifact) => artifact.id === copyRow.stateArtifactId) && !undone.tracks.some((track) => track.id === copyRow.targetId)
      await screenshot(cdp, `0${2 + round}-undo-${round}.png`)
      await pressRedo(cdp)
      await waitFor(async () => (await readStored(cdp, projectId)).processors.length === 2, 30_000, `redo ${round}`)
      await Bun.sleep(500)
      const redone = await readStored(cdp, projectId)
      const redoneCopy = redone.processors.find((row) => row.instanceId !== original.instanceId)
      const redoneArtifact = redone.artifacts.find((artifact) => artifact.id === redoneCopy?.stateArtifactId)
      const redoOk = Boolean(redoneCopy && same(redoneCopy.parameterOverrides, originalRow.parameterOverrides) && Boolean(redoneArtifact && redoneArtifact.sha256 === originalArtifact?.sha256 && redone.artifacts.some((artifact) => artifact.id === survivor?.stateArtifactId)))
      cycles.push({ round, undoOk, redoOk, survivorSha: survivorArtifact?.sha256 ?? null, redoneSha: redoneArtifact?.sha256 ?? null })
      cyclesPass &&= undoOk && redoOk
      await screenshot(cdp, `0${4 + round}-redo-${round}.png`)
    }

    await record("7-undo-redo-twice", cyclesPass, { cycles })

    // Redo recreated the copy, so the rest works on the rows as they are now.
    const current2 = await readStored(cdp, projectId)
    const redoneRow = current2.processors.find((row) => row.instanceId !== original.instanceId)

    if (!redoneRow) throw new Error("The copy is missing after Redo")
    const copySnapshotProcessor = (await snapshotOf(profile, projectId)).processors.find((entry) => "trackId" in entry.target && entry.target.trackId === redoneRow.targetId)

    if (!copySnapshotProcessor) throw new Error("Snapshot lacks the redone copy")
    // Audio: each alone, through the native export.
    const muteOnly = async (soloTrackId: string, muteTrackId: string) => mutate(profile, projectId, [{ kind: "track.mix.set", track: { source: "persisted", id: muteTrackId }, muted: true }, { kind: "track.mix.set", track: { source: "persisted", id: soloTrackId }, muted: false }])
    await muteOnly(redoneRow.targetId, lead.id)
    const copyAudio = await exportRms(profile, path.join(out, "copy-only.wav"), 6)
    await muteOnly(lead.id, redoneRow.targetId)
    const originalAudio = await exportRms(profile, path.join(out, "original-only.wav"), 6)
    await mutate(profile, projectId, [{ kind: "track.mix.set", track: { source: "persisted", id: redoneRow.targetId }, muted: false }])
    const ratioDb = 20 * Math.log10(Math.max(1e-12, copyAudio.rms) / Math.max(1e-12, originalAudio.rms))
    // Mix has no override on either plug-in: only the saved state holds it, so the copy matches the original only when the state was applied, and the original must differ from its defaults.
    const stateDb = 20 * Math.log10(Math.max(1e-12, originalAudio.rms) / Math.max(1e-12, defaultAudio.rms))
    await record("5-copy-processes-audio", copyAudio.rms > 1e-4 && Math.abs(ratioDb) < 0.5 && Math.abs(stateDb) > 1, { copy: copyAudio, original: originalAudio, defaults: defaultAudio, ratioDb, stateDb })

    // Edit the copy: the original keeps its values.
    await mutate(profile, projectId, [{ kind: "external-plugin.parameters.set", target: { kind: "track", track: { source: "persisted", id: redoneRow.targetId } }, processor: { source: "persisted", id: copySnapshotProcessor.id }, changes: [{ parameterId: paramIds.mix, normalizedValue: 0.1 }] }])
    const edited = await readStored(cdp, projectId)
    const editedOriginal = edited.processors.find((row) => row.instanceId === original.instanceId)
    const editedCopy = edited.processors.find((row) => row.instanceId === redoneRow.instanceId)
    await record("6-editing-the-copy-leaves-the-original", same(editedOriginal?.parameterOverrides, originalRow.parameterOverrides) && editedCopy?.parameterOverrides[String(paramIds.mix)] === 0.1, { original: editedOriginal?.parameterOverrides ?? null, copy: editedCopy?.parameterOverrides ?? null })
    await mutate(profile, projectId, [{ kind: "external-plugin.parameters.set", target: { kind: "track", track: { source: "persisted", id: redoneRow.targetId } }, processor: { source: "persisted", id: copySnapshotProcessor.id }, changes: [{ parameterId: paramIds.mix, normalizedValue: 0.8 }] }])


    // Save and cold restart: the app quits, the same profile starts again, the same project opens.
    const beforeRestart = await readStored(cdp, projectId)
    await current.quit()
    current = await launchApp({ runDirectory: current.runDirectory })
    await current.cdp.call("Page.navigate", { url: projectUrl })
    await waitFor(async () => (await evaluate(current.cdp, `Boolean(document.querySelector('[data-timeline-ruler="1"]'))`).catch(() => false)) === true, 90_000, "timeline after restart")
    await Bun.sleep(3_000)
    const restored = await readStored(current.cdp, projectId)
    await screenshot(current.cdp, "07-after-restart.png")
    await writeFile(path.join(out, "stored-after-restart.json"), JSON.stringify(restored, null, 2))

    // Nothing has played since this launch (a native session binds an instance until it is torn down, and Stop does not), so the editor's
    // own session holds the plug-in and is the only place Duplicate can read its state from: the playback host has no such instance, so a
    // copy with state means the editor session answered. The editor's state equals the saved one here (its GUI cannot be driven from the campaign).
    const restartCdp = current.cdp
    await selectTrack(restartCdp, trackIndex, leadName)
    await evaluate(restartCdp, `[...document.querySelectorAll('[data-external-effect-id] button')].find(b=>b.textContent?.trim()==='Open UI').click()`)
    await waitFor(async () => (await evaluate(restartCdp, `Boolean([...document.querySelectorAll('[data-external-effect-id] button')].find(b=>b.textContent?.trim()==='Close UI'))`)) === true, 90_000, "editor open after restart")
    await selectTrack(restartCdp, trackIndex, leadName)
    await pressKey(restartCdp, "d", "KeyD", 68, modifier.ctrl)
    await waitFor(async () => (await readStored(restartCdp, projectId)).processors.length === 3, 60_000, "third plug-in row")
    const third = await readStored(restartCdp, projectId)
    const thirdRow = third.processors.find((row) => !restored.processors.some((known) => known.instanceId === row.instanceId))
    const thirdArtifact = third.artifacts.find((artifact) => artifact.id === thirdRow?.stateArtifactId)
    await screenshot(restartCdp, "09-duplicate-after-restart.png")
    await record("9-duplicate-with-editor-open-and-no-playback", Boolean(thirdRow?.supportsState && thirdArtifact && thirdArtifact.sha256 === originalArtifact?.sha256 && !restored.processors.some((row) => row.stateArtifactId === thirdRow.stateArtifactId)), { copy: thirdArtifact?.sha256 ?? null, expected: originalArtifact?.sha256 ?? null, playedSinceLaunch: false })
    await evaluate(restartCdp, `[...document.querySelectorAll('[data-external-effect-id] button')].find(b=>b.textContent?.trim()==='Close UI')?.click()`)
    await Bun.sleep(1_500)
    await command(current.profile, ["host", "play"])
    await Bun.sleep(4_000)
    const instances = await instancesOf(current.profile, projectId)
    await command(current.profile, ["host", "stop"]).catch(() => undefined)
    const restoredShas = restored.processors.map((row) => restored.artifacts.find((artifact) => artifact.id === row.stateArtifactId)?.sha256 ?? null)
    await record("8-cold-restart", restored.processors.length === 2 && same(restored.processors.map((row) => row.instanceId).sort(), beforeRestart.processors.map((row) => row.instanceId).sort()) && restored.processors.every((row) => row.supportsState) && restoredShas.every((sha) => sha !== null && sha === originalArtifact?.sha256) && instances.length === 3, { processors: restored.processors.length, restoredShas, liveInstances: instances.map((instance) => instance.instanceId) })

    // A project saved by an older version: every row says supportsState false and holds no state. A third launch attaches it for the first time.
    await current.quit()
    current = await launchApp({ runDirectory: current.runDirectory })
    const oldCdp = current.cdp
    await oldCdp.call("Page.navigate", { url: projectUrl })
    await waitFor(async () => (await evaluate(oldCdp, `Boolean(document.querySelector('[data-timeline-ruler="1"]'))`).catch(() => false)) === true, 90_000, "timeline on the third launch")
    await downgradeRows(oldCdp, projectId)

    // Read before the reload: the mounted project may attach the plug-ins as soon as it loads.
    const downgraded = await readRaw(oldCdp, projectId)
    await reload(oldCdp)
    await command(current.profile, ["host", "play"])
    await Bun.sleep(4_000)
    await waitFor(async () => (await readStored(oldCdp, projectId)).processors.every((row) => row.supportsState), 60_000, "stored rows upgraded to supportsState")
    const upgraded = await readRaw(oldCdp, projectId)
    // The one thing that changed is manifest.supportsState (and the row's updatedAt): same instance, class, fingerprints, parameters.

    const stripped = (rows: typeof upgraded.rows) => rows.map((row) => {
      const { updatedAt: _updatedAt, manifest, ...rest } = row
      const { supportsState: _supportsState, ...manifestRest } = z.record(z.string(), z.json()).parse(manifest)

      return { ...rest, manifest: manifestRest }
    })

    await record("10-old-project-manifest-upgrades-without-history", downgraded.rows.length === 3 && downgraded.rows.every((row) => z.object({ manifest: z.object({ supportsState: z.boolean() }).passthrough() }).passthrough().parse(row).manifest.supportsState === false) && same(stripped(downgraded.rows), stripped(upgraded.rows)) && downgraded.history === upgraded.history, { rows: upgraded.rows.length, supportsStateBefore: downgraded.rows.map((row) => z.object({ manifest: z.object({ supportsState: z.boolean() }).passthrough() }).passthrough().parse(row).manifest.supportsState), historyUnchanged: downgraded.history === upgraded.history, otherFieldsEqual: same(stripped(downgraded.rows), stripped(upgraded.rows)) })

    // Playing, an edit now saves state: the row had no state and the capture skips rows that cannot save it.
    const oldSnapshot = await snapshotOf(current.profile, projectId)
    const oldProcessor = oldSnapshot.processors.find((entry) => "trackId" in entry.target && entry.target.trackId === lead.id)

    if (!oldProcessor) throw new Error("Snapshot lacks the original processor on the third launch")
    await mutate(current.profile, projectId, [{ kind: "external-plugin.parameters.set", target: { kind: "track", track: { source: "persisted", id: lead.id } }, processor: { source: "persisted", id: oldProcessor.id }, changes: [{ parameterId: paramIds.mix, normalizedValue: 0.3 }] }])
    await waitFor(async () => (await readStored(oldCdp, projectId)).processors.find((row) => row.instanceId === original.instanceId)?.stateArtifactId != null, 60_000, "state artifact after the edit")
    const savedOld = await readStored(oldCdp, projectId)
    const savedRow = savedOld.processors.find((row) => row.instanceId === original.instanceId)
    const savedArtifact = savedOld.artifacts.find((artifact) => artifact.id === savedRow?.stateArtifactId)
    await command(current.profile, ["host", "stop"]).catch(() => undefined)
    await record("11-edit-after-upgrade-saves-state", Boolean(savedRow?.supportsState && savedArtifact && savedArtifact.byteLength > 0 && savedArtifact.sha256 === savedRow.stateSha256), { supportsState: savedRow?.supportsState ?? null, sha256: savedArtifact?.sha256 ?? null, bytes: savedArtifact?.byteLength ?? null })
  } catch (error) {
    await screenshot(current.cdp, "failure.png").catch(() => undefined)
    await record("campaign", false, { error: error instanceof Error ? error.message : String(error) })
  } finally {
    await current.quit()
    await cleanupOwnedRunDirectory(current.runDirectory, [])
    const failed = steps.filter((step) => !step.pass)
    await writeFile(path.join(out, "results.json"), JSON.stringify({ overall: failed.length === 0 ? "PASS" : `FAIL (${failed.map((step) => step.step).join(", ")})`, projectId, steps }, null, 2))
    process.exitCode = failed.length === 0 ? 0 : 1
  }
}

await main()
