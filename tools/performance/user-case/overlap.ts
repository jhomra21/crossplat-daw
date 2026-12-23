#!/usr/bin/env bun
// Does the clip under a dragged clip keep sounding? One playback of the user case: the Track 3 clip is dragged onto the Track 4 clip, held
// there, and dropped. Records every worklet meter message for Track 4 with its page time and the time of the press, the arrival and the
// release, what the lane draws mid-hold (and a screenshot), and what the project stores afterwards.
// Track 4 alone peaks at 0.9; the two clips offset by the drag (1 s) sum to 1.44 once a second, so a peak above 1 means both sound.
// Usage: bun tools/performance/user-case/overlap.ts --dist <client build directory> --out <absolute json file>
import { rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { z } from "zod"
import { nativeGraphNodeId } from "@daw-browser/audio-engine/native-host-wire"
import { withProductionBrowserServer } from "../browser-harness"
import { waitUntil } from "../contract/drive"
import { argumentValue } from "../contract/spec"
import { evaluate } from "../profile/cdp"
import { click, paced, pointerRateHz } from "../interactions/input"
import { pause, seekToStart } from "../interactions/interactions"
import { buttonCenter, clipById, clipInLane, laneTop, pixelsPerBar, readPlayhead, viewportRect } from "../interactions/page-scripts"
import { assertDiskSpace, defaultBrowser, openSession } from "../interactions/session"
import { userCaseFixture } from "./fixture"

const dist = argumentValue("--dist", "")
const out = argumentValue("--out", "")

if (dist === "" || !path.isAbsolute(out)) throw new Error("--dist <dir> and an absolute --out <file> are required.")

const holdMs = 4000
const afterMs = 4000
const moveMs = 750

const recorder = `(()=>{
  const state = window.__overlap = [];
  const Worklet = window.AudioWorkletNode;
  window.AudioWorkletNode = class extends Worklet {
    constructor(...args) {
      super(...args);
      this.port.addEventListener('message', ({ data }) => {
        if (data?.type !== 'output-meters') return;
        const view = new DataView(data.bytes.buffer, data.bytes.byteOffset, data.bytes.byteLength);
        const at = performance.now();
        for (let index = 0; index < view.getUint32(4, true); index += 1) {
          const base = 8 + index * 24;
          state.push([at, view.getBigUint64(base, true).toString(), Math.max(view.getFloat32(base + 16, true), view.getFloat32(base + 20, true))]);
        }
      });
    }
  };
})();`

const rectSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number() })
const clipSchema = z.object({ id: z.string(), label: z.string(), titleY: z.number(), left: z.number(), top: z.number(), width: z.number() })
const drawnSchema = z.array(z.object({ id: z.string(), label: z.string(), left: z.number(), width: z.number(), onTopAt: z.array(z.string().nullable()) }))

const storedSchema = z.object({
  tracks: z.array(z.object({ id: z.string(), name: z.string() })),
  clips: z.array(z.object({ name: z.string(), trackId: z.string(), startSec: z.number(), duration: z.number() })),
})

const readStored = `(async () => {
  const request = (value) => new Promise((resolve, reject) => { value.onsuccess = () => resolve(value.result); value.onerror = () => reject(value.error) });
  const database = await request(indexedDB.open('daw-browser-project-' + new URL(location.href).searchParams.get('projectId')));
  const rows = await request(database.transaction('entities').objectStore('entities').getAll());
  database.close();
  return { tracks: rows.filter((row) => row.kind === 'track').map((row) => ({ id: row.id, name: row.value.name })), clips: rows.filter((row) => row.kind === 'clip').map((row) => row.value) };
})()`

// Every clip of the lane that holds the dragged clip, with the clip on top at 5%, 20% and 80% of the dragged clip's visible width.
const drawn = (id: string) => `(()=>{
  const dragged = document.querySelector('[data-timeline-clip-id=${JSON.stringify(id)}]');
  const lane = dragged.closest('[data-timeline-track-lane]');
  const box = dragged.getBoundingClientRect();
  const viewport = document.querySelector('[data-timeline-scroll-viewport="1"]').getBoundingClientRect();
  const right = Math.min(box.right, viewport.right);
  return [...lane.querySelectorAll('[data-timeline-clip-id]')].map((clip) => {
    const r = clip.getBoundingClientRect();
    return { id: clip.getAttribute('data-timeline-clip-id'), label: clip.getAttribute('aria-label'), left: r.left, width: r.width,
      onTopAt: [0.05, 0.2, 0.8].map((f) => document.elementsFromPoint(box.left + (right - box.left) * f, box.top + box.height * 0.7).map((element) => element.closest('[data-timeline-clip-id]')).find(Boolean)?.getAttribute('data-timeline-clip-id') ?? null) };
  });
})()`

const runtimePath = path.join(tmpdir(), `overlap-runtime-${process.pid}.js`)

await writeFile(runtimePath, "export {}\n")

await withProductionBrowserServer(path.resolve(dist), runtimePath, async (server) => {
  await assertDiskSpace()
  const session = await openSession({ browser: Bun.env.PERF_BROWSER ?? defaultBrowser, rootUrl: server.url.toString(), fixture: userCaseFixture, expectHz: undefined, extraInstallScript: recorder })

  try {
    const cdp = session.cdp()
    const now = async () => z.number().parse(await evaluate(cdp, "performance.now()"))
    const head = async () => z.number().parse(await evaluate(cdp, readPlayhead))

    const mouse = async (type: string, x: number, y: number, button: string, buttons: number) => {
      await cdp.send("Input.dispatchMouseEvent", { type, x, y, button, buttons, clickCount: type === "mouseMoved" ? 0 : 1 })
    }

    await pause(cdp)
    await seekToStart(cdp)
    const before = storedSchema.parse(await evaluate(cdp, readStored))
    const source = clipSchema.parse(await evaluate(cdp, clipInLane(2)))
    const viewport = rectSchema.parse(await evaluate(cdp, viewportRect))
    const barWidth = z.number().parse(await evaluate(cdp, pixelsPerBar))
    const laneStep = z.number().parse(await evaluate(cdp, `${laneTop(3)} - ${laneTop(2)}`))
    const from = { x: viewport.left + (viewport.right - viewport.left) * 0.2, y: source.titleY }
    const to = { x: from.x + barWidth * 0.5, y: from.y + laneStep }

    await click(cdp, z.object({ x: z.number(), y: z.number() }).parse(await evaluate(cdp, buttonCenter("Play"))))
    await waitUntil(cdp, `${readPlayhead} >= 0.5`)
    await mouse("mouseMoved", from.x, from.y, "none", 0)
    const pressed = { at: await now(), playheadSec: await head() }
    await mouse("mousePressed", from.x, from.y, "left", 1)
    const steps = Math.round(moveMs / 1000 * pointerRateHz)

    await paced(steps, pointerRateHz, (index) => mouse("mouseMoved", from.x + (to.x - from.x) * (index + 1) / steps, from.y + (to.y - from.y) * (index + 1) / steps, "left", 1))
    const arrived = { at: await now(), playheadSec: await head() }

    await Bun.sleep(holdMs / 2)
    const lane = drawnSchema.parse(await evaluate(cdp, drawn(source.id)))
    const shot = z.object({ data: z.string() }).parse(await cdp.send("Page.captureScreenshot", { format: "png" }))

    await writeFile(out.replace(/\.json$/, "-hold.png"), Buffer.from(shot.data, "base64"))
    await Bun.sleep(holdMs / 2)
    const releasedAt = { at: await now(), playheadSec: await head() }
    await mouse("mouseReleased", to.x, to.y, "left", 0)
    await Bun.sleep(afterMs)
    const ended = { at: await now(), playheadSec: await head() }
    await pause(cdp)

    const messages = z.array(z.tuple([z.number(), z.string(), z.number()])).parse(await evaluate(cdp, "window.__overlap"))
    const after = storedSchema.parse(await evaluate(cdp, readStored))
    const dropped = clipSchema.parse(await evaluate(cdp, clipById(source.id)))
    const nodeOf = (name: string) => nativeGraphNodeId(z.string().parse(before.tracks.find((track) => track.name === name)?.id)).toString()
    const track4 = messages.filter(([, node]) => node === nodeOf("Dynamics 4")).map(([at, , peak]) => [at, peak] as const)
    const doubled = track4.filter(([at, peak]) => at >= pressed.at && peak > 1.001)

    const named = (stored: z.infer<typeof storedSchema>) => stored.clips.filter((clip) => stored.tracks.some((track) => track.id === clip.trackId && ["Dynamics 3", "Dynamics 4"].includes(track.name)))
      .map((clip) => ({ name: clip.name, track: stored.tracks.find((track) => track.id === clip.trackId)?.name, startSec: clip.startSec, duration: clip.duration }))

    const summary = {
      arrivedMs: Math.round(arrived.at - pressed.at), releasedMs: Math.round(releasedAt.at - pressed.at),
      firstDoubledMs: doubled[0] ? Math.round(doubled[0][0] - pressed.at) : null,
      lastDoubledMsAfterRelease: doubled.length > 0 ? Math.round((doubled.at(-1)?.[0] ?? 0) - releasedAt.at) : null,
      doubledMessages: doubled.length, maxPeakWhileHeld: Math.max(0, ...track4.filter(([at]) => at >= arrived.at && at <= releasedAt.at).map(([, peak]) => peak)),
      maxPeakFrom500msAfterRelease: Math.max(0, ...track4.filter(([at]) => at >= releasedAt.at + 500 && at <= ended.at).map(([, peak]) => peak)),
      messageIntervalMs: track4.length > 1 ? Math.round(((track4.at(-1)?.[0] ?? 0) - (track4[0]?.[0] ?? 0)) / (track4.length - 1)) : null,
    }

    await writeFile(out, JSON.stringify({ dist, summary, pressed, arrived, released: releasedAt, ended, lane, dropped, storedBefore: named(before), storedAfter: named(after), track4 }, null, 1))
    console.log(JSON.stringify({ summary, lane, storedAfter: named(after) }))
  } finally {
    await session.quit()
  }
})

await rm(runtimePath, { force: true })
