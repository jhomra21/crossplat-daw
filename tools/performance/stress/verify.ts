// Checks that a stress project is really in the app: what the import stored (read from the project's IndexedDB), and, while it plays, that the tracks make sound and no meter clips.
import { z } from "zod"
import { evaluate, type Cdp } from "../profile/cdp"
import { click, dragThrough, wheel } from "../interactions/input"
import { pause } from "../interactions/interactions"
import { buttonCenter, laneTop, pixelsPerBar, readPlayhead, rulerRect, viewportRect, visibleStartBar } from "../interactions/page-scripts"
import { planCounts, type PlannedTrack, type ProjectPlan } from "./plan"

const storedSchema = z.object({ tracks: z.number(), clips: z.number(), notes: z.number(), effects: z.number(), lanes: z.number(), points: z.number() })

// The editor's project database: one row per track, clip, device (instruments and arpeggiators are stored as devices) and automation envelope.
const readStored = `(async () => {
  const id = new URL(location.href).searchParams.get("projectId")
  const db = await new Promise((resolve, reject) => { const request = indexedDB.open("daw-browser-project-" + id); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) })
  const rows = await new Promise((resolve) => { const request = db.transaction("entities").objectStore("entities").getAll(); request.onsuccess = () => resolve(request.result) })
  db.close()
  const of = (kind) => rows.filter((row) => row.kind === kind)

  return {
    tracks: of("track").length, clips: of("clip").length, effects: of("effect").length, lanes: of("automation-envelope").length,
    notes: of("clip").reduce((total, row) => total + (row.value.midi?.notes.length ?? 0), 0),
    points: of("automation-envelope").reduce((total, row) => total + row.value.points.length, 0),
  }
})()`

export const verifyStored = async (cdp: Cdp, plan: ProjectPlan) => {
  const counts = planCounts(plan)
  const stored = storedSchema.parse(await evaluate(cdp, readStored))

  const comparisons = [
    ["tracks", stored.tracks, counts.tracks + counts.groups + counts.returns],
    ["clips", stored.clips, counts.audioClips + counts.midiClips],
    ["notes", stored.notes, counts.notes],
    ["devices", stored.effects, counts.devices + plan.tracks.filter((track) => track.instrument !== undefined).length + plan.tracks.filter((track) => track.arpeggiator !== undefined).length],
    ["lanes", stored.lanes, counts.lanes],
    ["points", stored.points, counts.automationPoints],
  ] as const

  const wrong = comparisons.filter(([, found, wanted]) => found !== wanted)

  if (wrong.length > 0) throw new Error(`The imported project differs from the plan: ${wrong.map(([name, found, wanted]) => `${name} ${found} (plan ${wanted})`).join(", ")}`)

  return Object.fromEntries(comparisons.map(([name, found]) => [`stored.${name}`, found]))
}

const meterSchema = z.object({ levels: z.record(z.string(), z.number()), clipped: z.array(z.string()) })

// Samples every mounted track meter for `ms`: the highest level each reached, and which clip LEDs lit or bars reached the clipping level.
const sampleMeters = (ms: number) => `new Promise((resolve) => {
  const levels = {}
  const clipped = new Set()
  const read = () => {
    for (const led of document.querySelectorAll('[aria-label$=" clip indicator"]')) {
      const label = led.getAttribute("aria-label")
      const scales = [...led.closest(".track-meter-strip").querySelectorAll(".bg-meter-well > div")].map((bar) => Number(/scaleY\\(([\\d.e-]+)\\)/.exec(bar.style.transform)?.[1] ?? 0))
      const peak = Math.max(0, ...scales)

      levels[label] = Math.max(levels[label] ?? 0, peak)
      if (led.getAttribute("data-clipped") === "true" || peak >= 0.98) clipped.add(label)
    }
  }
  const timer = setInterval(read, 30)

  setTimeout(() => { clearInterval(timer); resolve({ levels, clipped: [...clipped] }) }, ${ms})
})`

const scrollRowsTo = (top: number) => `(() => { document.querySelector('[data-timeline-scroll-viewport="1"]').scrollTop = ${top}; return true })()`

const pageMs = 4000
const settleMs = 300

// The all-play section of the arrangement lasts 64 s; a walk longer than this would run past it.
const maxWalkSec = 55

// The second a stretch of the arrangement starts that the most tracks have a clip in, for `windowSec` seconds on end.
const busiestStart = (plan: ProjectPlan, windowSec: number) => {
  const candidates = plan.tracks.flatMap((track) => track.clips.map((clip) => clip.startSec))
  const covering = (start: number) => plan.tracks.filter((track) => track.clips.some((clip) => clip.startSec <= start && clip.startSec + clip.durationSec >= start + windowSec)).length

  return candidates.reduce((best, start) => (covering(start) > covering(best) ? start : best), candidates[0] ?? 0)
}

// Whether the track should be heard in [from, to] seconds of the project: an audio clip that covers it, or an instrument clip with a note that starts in it.
const soundsIn = (track: PlannedTrack, from: number, to: number, tempoBpm: number) => track.clips.some((clip) => {
  if (clip.kind === "audio") return clip.startSec <= from && clip.startSec + clip.durationSec >= to

  return clip.notes.some((note) => {
    const at = clip.startSec + (note.beat * 60) / tempoBpm

    return at >= from && at <= to - 0.3 && clip.startSec <= at && at < clip.startSec + clip.durationSec
  })
})

// Plays from where the most tracks have a clip and walks down the rows, one screen of rows per step, so each track's meter is mounted for a while.
// A track that should sound in its step (see soundsIn) and stays silent fails the run.
export const verifySound = async (cdp: Cdp, plan: ProjectPlan) => {
  const viewport = z.object({ top: z.number(), bottom: z.number(), left: z.number() }).parse(await evaluate(cdp, viewportRect))
  const page = viewport.bottom - viewport.top
  const rowPx = z.number().parse(await evaluate(cdp, `${laneTop(1)} - ${laneTop(0)}`))
  const stepPx = page * 0.9
  const steps = Math.max(1, Math.ceil((plan.tracks.length * rowPx) / stepPx))
  const stepSec = (pageMs + settleMs) / 1000
  const startSec = busiestStart(plan, steps * stepSec + 2)
  const startBar = startSec / 2
  const barPx = z.number().parse(await evaluate(cdp, pixelsPerBar))
  const ruler = z.object({ left: z.number(), top: z.number(), bottom: z.number() }).parse(await evaluate(cdp, rulerRect))

  // The view follows the app's own scroll state, so it is moved with the wheel like a user would; 40 events cover the distance.
  const events = 40

  await wheel(cdp, { x: viewport.left + 200, y: viewport.top + 100 }, { deltaX: ((startBar - 1) * barPx) / events, deltaY: 0, durationMs: (events / 120) * 1000 })
  await Bun.sleep(500)
  // A drag on the lower part of the ruler is the scrub that moves the playhead (the interaction harness uses it); a plain click there does not.
  const grab = { x: viewport.left + barPx * 0.5, y: ruler.top + (ruler.bottom - ruler.top) * 0.75 }

  await dragThrough(cdp, grab, [{ x: grab.x + 6, y: grab.y }], 150)
  await Bun.sleep(300)
  const sought = z.number().parse(await evaluate(cdp, readPlayhead))

  if (Math.abs(sought - startSec) > 8) throw new Error(`The playhead is at ${sought.toFixed(1)} s, not near ${startSec.toFixed(1)} s where the sound check starts (view starts at bar ${JSON.stringify(await evaluate(cdp, visibleStartBar))}, ${barPx} px per bar, ruler ${JSON.stringify(ruler)}, grab ${JSON.stringify(grab)}).`)

  await click(cdp, z.object({ x: z.number(), y: z.number() }).parse(await evaluate(cdp, buttonCenter("Play"))))
  await Bun.sleep(1000)

  const levels: Record<string, number> = {}
  const clipped = new Set<string>()
  const silent: string[] = []
  const verified = new Set<string>()
  const rounds = steps * stepSec * 3 < maxWalkSec ? 3 : 1

  // A sparse instrument track can have no note in its first step, so a short project is walked again until each track has had a window with sound in it.
  for (let round = 0; round < rounds; round += 1) {
    if (round > 0 && verified.size >= plan.tracks.length) break

    for (let step = 0; step < steps; step += 1) {
      await evaluate(cdp, scrollRowsTo(step * stepPx))
      await Bun.sleep(settleMs)
      const from = z.number().parse(await evaluate(cdp, readPlayhead))
      const seen = meterSchema.parse(await evaluate(cdp, sampleMeters(pageMs)))
      const to = z.number().parse(await evaluate(cdp, readPlayhead))


      for (const [label, level] of Object.entries(seen.levels)) {
        levels[label] = Math.max(levels[label] ?? 0, level)
        const track = plan.tracks[Number(/^Track (\d+) /.exec(label)?.[1]) - 1]

        if (!track || !soundsIn(track, from, to, plan.tempoBpm)) continue
        verified.add(label)

        if (level < 0.002) silent.push(`${label.replace(" clip indicator", "")} (${track.trackKind}, ${from.toFixed(1)}-${to.toFixed(1)} s)`)
      }

      for (const label of seen.clipped) clipped.add(label)
    }
  }

  await evaluate(cdp, scrollRowsTo(0))
  await pause(cdp)

  if (clipped.size > 0) throw new Error(`Meters reached 0 dB or clipped: ${[...clipped].join(", ")}`)

  if (silent.length > 0) throw new Error(`No signal on ${silent.length} track readings where the plan has sound: ${silent.slice(0, 12).join(", ")}`)

  return {
    "sound.metersSeen": Object.keys(levels).length,
    "sound.tracksVerified": verified.size,
    "sound.tracksTotal": plan.tracks.length,
    "sound.silentTracks": silent.length,
    "sound.clippedMeters": clipped.size,
    "sound.peakLevel": Math.max(0, ...Object.values(levels)),
  }
}
