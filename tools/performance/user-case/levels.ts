#!/usr/bin/env bun
// What the user hears and sees in the 6-track user case: the peak and RMS the audio core measured for every track and the master, and when each
// clip light and red meter bar turned on, for one playback from the start and then during every interaction. It also checks what the project stores.
// The listeners add load: run it for levels, not for frame times.
// Usage: bun tools/performance/user-case/levels.ts --dist <client build directory> --out <absolute json file>
import { rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { z } from "zod"
import { nativeGraphNodeId } from "@daw-browser/audio-engine/native-host-wire"
import { withProductionBrowserServer } from "../browser-harness"
import { waitUntil } from "../contract/drive"
import { argumentValue } from "../contract/spec"
import { evaluate, type Cdp } from "../profile/cdp"
import { click } from "../interactions/input"
import { pause, runPass, seekToStart } from "../interactions/interactions"
import { buttonCenter, readPlayhead } from "../interactions/page-scripts"
import { assertDiskSpace, defaultBrowser, openSession } from "../interactions/session"
import { userCaseFixture } from "./fixture"
import { userCaseClips, userCaseTracks } from "./spec"

const dist = argumentValue("--dist", "")
const out = argumentValue("--out", "")

if (dist === "" || !path.isAbsolute(out)) throw new Error("--dist <dir> and an absolute --out <file> are required.")

// Installed before the app starts: every worklet's meter messages (the core's per-node mean square and peak, what the meters are drawn from)
// and every change of a clip light or meter bar, each with the playhead at that moment.
const recorder = `(()=>{
  const playhead = () => ${readPlayhead};
  const state = window.__levels = { nodes: {}, bars: {}, lights: [], red: [] };
  const Worklet = window.AudioWorkletNode;
  window.AudioWorkletNode = class extends Worklet {
    constructor(...args) {
      super(...args);
      this.port.addEventListener('message', ({ data }) => {
        if (data?.type !== 'output-meters') return;
        const view = new DataView(data.bytes.buffer, data.bytes.byteOffset, data.bytes.byteLength);
        for (let index = 0; index < view.getUint32(4, true); index += 1) {
          const base = 8 + index * 24;
          const node = state.nodes[view.getBigUint64(base, true).toString()] ??= { peak: 0, rms: 0, firstClipSec: null };
          const peak = Math.max(view.getFloat32(base + 16, true), view.getFloat32(base + 20, true));
          node.peak = Math.max(node.peak, peak);
          node.rms = Math.max(node.rms, Math.sqrt(view.getFloat32(base + 8, true)), Math.sqrt(view.getFloat32(base + 12, true)));
          if (peak >= 1 && node.firstClipSec === null) node.firstClipSec = playhead();
        }
      });
    }
  };
  const labelOf = (strip) => strip.querySelector('[aria-label$=" clip indicator"]').getAttribute('aria-label').replace(' clip indicator', '');
  new MutationObserver((records) => {
    for (const { target, attributeName } of records) {
      const strip = target.closest?.('.track-meter-strip');
      if (!strip) continue;
      if (attributeName === 'data-clipped') state.lights.push({ label: labelOf(strip), lit: target.dataset.clipped === 'true', playheadSec: playhead() });
      else if (target.parentElement?.classList.contains('bg-meter-well')) {
        const label = labelOf(strip);
        state.bars[label] = Math.max(state.bars[label] ?? 0, Number(/scaleY\\(([\\d.e-]+)\\)/.exec(target.style.transform)?.[1] ?? 0));
        if (target.classList.contains('bg-meter-clipping') && !state.red.some((entry) => entry.label === label)) state.red.push({ label, playheadSec: playhead() });
      }
    }
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-clipped', 'class', 'style'] });
})();`

const litLabels = `[...document.querySelectorAll('[aria-label$=" clip indicator"][data-clipped="true"]')].map((led) => led.getAttribute('aria-label').replace(' clip indicator', ''))`
const unlatch = `(() => { for (const led of document.querySelectorAll('[aria-label$=" clip indicator"][data-clipped="true"]')) led.click(); return true })()`
const reset = `(() => { ${unlatch}; Object.assign(window.__levels, { nodes: {}, bars: {}, lights: [], red: [] }); return true })()`

const readingSchema = z.object({
  nodes: z.record(z.string(), z.object({ peak: z.number(), rms: z.number(), firstClipSec: z.number().nullable() })),
  bars: z.record(z.string(), z.number()),
  lights: z.array(z.object({ label: z.string(), lit: z.boolean(), playheadSec: z.number() })),
  red: z.array(z.object({ label: z.string(), playheadSec: z.number() })),
  stillLit: z.array(z.string()),
})

const storedSchema = z.object({
  tracks: z.array(z.object({ id: z.string(), name: z.string() })),
  clips: z.array(z.object({ name: z.string(), trackId: z.string(), startSec: z.number(), duration: z.number(), gain: z.number() })),
})

// The clips the editor mounts are only the ones in view, so the stored project is what proves the content.
const readStored = `(async () => {
  const request = (value) => new Promise((resolve, reject) => { value.onsuccess = () => resolve(value.result); value.onerror = () => reject(value.error) });
  const database = await request(indexedDB.open('daw-browser-project-' + new URL(location.href).searchParams.get('projectId')));
  const rows = await request(database.transaction('entities').objectStore('entities').getAll());
  database.close();
  return { tracks: rows.filter((row) => row.kind === 'track').map((row) => ({ id: row.id, name: row.value.name })), clips: rows.filter((row) => row.kind === 'clip').map((row) => row.value) };
})()`

const runtimePath = path.join(tmpdir(), `levels-runtime-${process.pid}.js`)

await writeFile(runtimePath, "export {}\n")

await withProductionBrowserServer(path.resolve(dist), runtimePath, async (server) => {
  await assertDiskSpace()
  const session = await openSession({ browser: Bun.env.PERF_BROWSER ?? defaultBrowser, rootUrl: server.url.toString(), fixture: userCaseFixture, expectHz: undefined, extraInstallScript: recorder })

  try {
    const cdp: Cdp = session.cdp()
    const stored = storedSchema.parse(await evaluate(cdp, readStored))

    if (stored.tracks.length !== userCaseTracks || stored.clips.length !== userCaseClips.length) throw new Error(`The stored project has ${stored.tracks.length} tracks and ${stored.clips.length} clips.`)

    const trackNames = new Map(stored.tracks.map((track) => [nativeGraphNodeId(track.id).toString(), track.name]))

    // The only metered node that is no stored track is the master.
    const read = async () => {
      const reading = readingSchema.parse(await evaluate(cdp, `({ ...window.__levels, stillLit: ${litLabels} })`))

      return { ...reading, nodes: Object.fromEntries(Object.entries(reading.nodes).map(([id, node]) => [trackNames.get(id) ?? "Master", node])) }
    }

    const reach = (seconds: number) => waitUntil(cdp, `${readPlayhead} >= ${seconds}`)

    await pause(cdp)
    await seekToStart(cdp)
    await evaluate(cdp, reset)
    await click(cdp, z.object({ x: z.number(), y: z.number() }).parse(await evaluate(cdp, buttonCenter("Play"))))
    // All six tracks sound for the first 8 s; after that only track 1 does.
    await reach(8.5)
    const allSix = await read()

    await evaluate(cdp, reset)
    await reach(16)
    const oneTrack = await read()

    await pause(cdp)
    const interactions: Record<string, z.infer<typeof readingSchema>> = {}

    await runPass({
      cdp, budgetMs: session.screen.budgetMs, scale: 1, trace: false, rewindPlayingDrags: userCaseFixture.rewindPlayingDrags, shot: async () => undefined,
      observe: {
        start: async () => { await evaluate(cdp, reset) },
        stop: async (name) => { interactions[name] = await read() },
      },
    })

    await writeFile(out, JSON.stringify({ dist, stored, playback: { allSix, oneTrack }, interactions }, null, 2))

    for (const [name, reading] of Object.entries({ "play 0-8.5s": allSix, "play 8.5-16s": oneTrack, ...interactions })) {
      const peaks = Object.entries(reading.nodes).toSorted().map(([node, { peak }]) => `${node.replace("Dynamics ", "T")} ${peak.toFixed(3)}`).join(" ")
      const lit = reading.lights.filter((light) => light.lit).map((light) => `${light.label}@${light.playheadSec.toFixed(2)}s`).join(",")

      console.log(`${name.padEnd(20)} peaks: ${peaks}  turned on: ${lit || "none"}  lit now: ${reading.stillLit.join(",") || "none"}`)
    }
  } finally {
    await session.quit()
  }
})

await rm(runtimePath, { force: true })
