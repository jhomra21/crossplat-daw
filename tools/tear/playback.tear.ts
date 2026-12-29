// Playback: the real useTimelinePlayback hook, controller, reconciliation and worklet session classes. Only the audio
// boundary (fake-worklet.ts) and the audio file reader are stand-ins. Run with `tear test --conditions browser`.
//
// Ways playback can fail, and the rule that catches each:
//   a Play that nothing stopped ends silent, with or without an error          play-kept
//   a Stop or Pause is lost and the transport runs anyway                      stop-wins
//   the app sends the engine something it already gave back                    no-released-send
//   a temporary "busy", missing page or rejection tears down the session       no-fault, play-kept
//   after things settle the engine plays other clips or mutes than the project engine-matches-project
import "fake-indexeddb/auto"
import { assert, choice, host, knownBug, test, type Choice } from "@anomaly/tear/mbt"
import { createRoot, createSignal, flush } from "solid-js"
import type { RuntimeTrack } from "~/lib/timeline-runtime-types"
import { compileLivePlaybackSnapshot } from "~/lib/live-playback-snapshot"
import { useTimelinePlayback } from "~/hooks/useTimelinePlayback"
import { AudioHost, createAudioContext, installBrowserAudioGlobals, reportFrames, sampleRate } from "./fake-worklet"

const assetSec = 220
const trackIds = ["a", "b", "c"]

// Back-to-back slices of one long file. Each track cuts half a second after the previous one and reads its own stretch of
// the file, so three tracks together need more pages than the worklet holds.
const slicedTracks = (): RuntimeTrack[] => trackIds.map((id, track) => ({
  id,
  name: id,
  volume: 1,
  kind: "audio",
  clips: Array.from({ length: 30 }, (_, index) => {
    const startSec = index * 2 + track * 0.5

    return {
      id: `${id}${index}`, name: id, color: "#fff", startSec, duration: 2, bufferOffsetSec: startSec + track * 70, mediaReady: true,
      sourceAssetKey: "long", sourceDurationSec: assetSec, sourceSampleRate: sampleRate, sourceChannelCount: 1,
    }
  }),
}))

const descriptor = {
  identity: "long",
  durationSec: assetSec,
  frameCount: assetSec * sampleRate,
  sampleRate,
  channelCount: 1,
  async *readPages({ startFrame = 0, endFrame = assetSec * sampleRate } = {}) {
    for (let frame = startFrame; frame < endFrame; frame += 16_384) {
      const frameCount = Math.min(16_384, endFrame - frame)
      yield { startFrame: frame, frameCount, sampleRate, channelCount: 1, planes: [new Float32Array(frameCount)] }
    }
  },
}

// Enough microtask turns for every continuation a delivered message releases.
const drain = async () => {
  for (let turn = 0; turn < 200; turn += 1) await undefined
}

const openApp = () => {
  // In open, not at load: tear installs its own fetch in between.
  installBrowserAudioGlobals()
  const audio = new AudioHost()
  const faults: string[] = []
  const logged: string[] = []
  const { error: realError, warn: realWarn, debug: realDebug } = console
  const context = createAudioContext(audio)
  let audioContext: AudioContext | null = null
  console.error = (...parts) => { logged.push(parts.map((part) => part instanceof Error ? part.message : String(part)).join(" ")) }

  console.warn = () => {}

  console.debug = () => {}

  const app = createRoot((dispose) => {
    const [tracks, setTracks] = createSignal<RuntimeTrack[]>(slicedTracks())
    const [loopEnabled, setLoopEnabled] = createSignal(false)

    const playback = useTimelinePlayback(
      {
        currentTimelineSec: 0,
        // As the real engine: a context exists only once a gesture asked for one.
        ensureAudio: () => { audioContext = context },
        getAudioContext: () => audioContext,
        resume: async () => {},
        applyAutomationAtTimelineSec: () => {},
        cancelAutomationSchedules: () => {},
        onTransportPause: () => {},
        onTransportSeek: () => {},
        onTransportStart: () => {},
        onTransportStop: () => {},
        scheduleAutomationFromPlayhead: () => {},
        stopAllSources: () => {},
      },
      { bpm: () => 120, getTracks: tracks, loopEnabled, loopStartSec: () => 4, loopEndSec: () => 8 },
      undefined,
      {
        projectGeneration: () => 1,
        compileSnapshot: async (transport) => compileLivePlaybackSnapshot({
          revision: 1, bpm: 120, transport, tracks: tracks(),
          renderState: { fx: { masterVolume: 1, masterFxInstances: [], trackFx: {} }, automationEnvelopes: [] },
          sidechainRoutes: [],
        }),
        resolveAudioSource: async () => descriptor,
        reportFault: (message) => { faults.push(message) },
      },
    )

    return { playback, tracks, setTracks, loopEnabled, setLoopEnabled, dispose }
  })

  flush()

  return { ...app, looped: false, audio, faults, logged, restoreConsole: () => { Object.assign(console, { error: realError, warn: realWarn, debug: realDebug }) } }
}

type App = ReturnType<typeof openApp>

type Act =
  | { op: "play" | "stop" | "pause" | "loop" | "settle" }
  | { op: "seek"; sec: number }
  | { op: "mute" | "delete"; track: string }
  | { op: "run"; messages: number }
  | { op: "tick"; reports: number }

type Snap = {
  playing: boolean
  engineRunning: boolean
  pending: number
  playhead: number
  problems: string[]
  faults: string[]
  logged: string[]
  mismatch: string[]
}

const run = async (app: App, messages: number) => {
  for (let count = 0; count < messages && app.audio.pending > 0; count += 1) {
    app.audio.deliverOne()
    await drain()
    flush()
  }
}

const tick = async (app: App, reports: number) => {
  for (let count = 0; count < reports; count += 1) {
    app.audio.engine?.report()
    await drain()
    flush()
  }
}

// What the engine plays at its frame, against what the project says plays there.
const mismatchAt = (app: App, frame: number) => {
  const engine = app.audio.engine

  if (!engine?.running) return []

  return app.tracks().flatMap((track) => {
    const near = track.clips.some((clip) => Math.abs(clip.startSec * sampleRate - frame) < reportFrames
      || Math.abs((clip.startSec + clip.duration) * sampleRate - frame) < reportFrames)

    if (near) return []

    const expected = track.clips
      .filter((clip) => clip.startSec * sampleRate <= frame && (clip.startSec + clip.duration) * sampleRate > frame)
      .map((clip) => Math.round((clip.bufferOffsetSec ?? 0) * sampleRate + frame - clip.startSec * sampleRate))

    const node = engine.graph?.nodes.find((candidate) => candidate.id === track.id)

    const actual = engine.sources
      .filter((source) => source.id === track.id && source.start <= engine.frame && source.stop > engine.frame)
      .map((source) => Math.round(source.offset + engine.frame - source.start))

    const muted = Boolean(node?.mixer?.muted)
    const wrong: string[] = []

    if (JSON.stringify(expected) !== JSON.stringify(actual)) wrong.push(`${track.id}@${frame}: project reads ${expected}, engine reads ${actual}`)

    if (muted !== Boolean(track.muted)) wrong.push(`${track.id}: project muted=${Boolean(track.muted)}, engine muted=${muted}`)

    return wrong
  })
}

// Raw frames run on through a loop (portable-playback-schedule.ts:480), so once a transport has looped the song position
// is the raw frame less some whole number of loop passes. Any one such position has to explain every track.
const mismatch = (app: App) => {
  const engine = app.audio.engine

  if (!engine?.running) return []
  const passFrames = 4 * sampleRate
  const passes = app.looped ? Math.floor(engine.frame / passFrames) : 0
  let wrong = mismatchAt(app, engine.frame)

  for (let pass = 1; pass <= passes && wrong.length > 0; pass += 1) {
    const candidate = mismatchAt(app, engine.frame - pass * passFrames)

    if (candidate.length === 0) wrong = candidate
  }

  return wrong
}

const playbackHost = host<App, Act, null, Snap>({
  open: openApp,
  async act(app, action) {
    const { playback } = app

    if (action.op === "play") void playback.handlePlay(app.tracks())
    else if (action.op === "stop") {
      app.looped = app.loopEnabled()
      void playback.handleStop()
    }
    else if (action.op === "pause") void playback.handlePause()
    else if (action.op === "seek") playback.setPlayhead(action.sec, app.tracks())
    else if (action.op === "loop") {
      app.looped = true
      app.setLoopEnabled(!app.loopEnabled())
    }
    else if (action.op === "mute") app.setTracks(app.tracks().map((track) => track.id === action.track ? { ...track, muted: !track.muted } : track))
    else if (action.op === "delete") {
      app.setTracks(app.tracks().map((track) => track.id === action.track ? { ...track, clips: track.clips.filter((_, index) => index !== 3) } : track))
    } else if (action.op === "run") await run(app, action.messages)
    else if (action.op === "tick") await tick(app, action.reports)
    else {
      // Let everything finish: ten seconds of engine time, each report's messages answered before the next, so a due
      // refresh or resubmit runs.
      for (let report = 0; report < 200; report += 1) {
        await run(app, 100_000)
        await tick(app, 1)
      }

      await run(app, 100_000)
    }

    await drain()
    flush()

    return null
  },
  observe: (app) => ({
    playing: app.playback.isPlaying(),
    engineRunning: app.audio.engine?.running ?? false,
    pending: app.audio.pending,
    playhead: app.playback.playheadSec(),
    problems: [...app.audio.problems],
    faults: [...app.faults],
    logged: [...app.logged],
    mismatch: mismatch(app),
  }),
  close(app) {
    app.playback.handleStop().catch(() => {})
    app.dispose()
    app.restoreConsole()
  },
})

type State = {
  wanted: "playing" | "paused" | "stopped"
  settled: boolean
  edited: boolean
  // A Play asked for after a Stop or Pause that may still be in flight.
  halted: boolean
  replayed: boolean
  sought: boolean
}

export default test<Act, State, { playback: typeof playbackHost }>({
  id: "playback",
  maxSteps: 24,
  hosts: { playback: playbackHost },
  state: () => ({ wanted: "stopped", settled: false, edited: false, halted: false, replayed: false, sought: false }),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "play" }, 5),
      choice<Act>({ op: "stop" }, 2),
      choice<Act>({ op: "pause" }),
      choice<Act>({ op: "seek", sec: 0 }),
      choice<Act>({ op: "seek", sec: 5 }),
      choice<Act>({ op: "seek", sec: 29 }),
      choice<Act>({ op: "mute", track: "a" }, 2),
      choice<Act>({ op: "delete", track: "b" }),
      choice<Act>({ op: "loop" }),
      choice<Act>({ op: "run", messages: 1 }, 2),
      choice<Act>({ op: "run", messages: 12 }, 2),
      choice<Act>({ op: "run", messages: 120 }, 2),
      choice<Act>({ op: "run", messages: 10_000 }, 3),
      choice<Act>({ op: "tick", reports: 1 }),
      choice<Act>({ op: "tick", reports: 20 }, 4),
      choice<Act>({ op: "tick", reports: 100 }, 2),
      choice<Act>({ op: "settle" }, 3),
    ]
  },
  act(w, action) {
    if (action.op === "play" && w.state.halted) w.state.replayed = true

    if (action.op === "stop" || action.op === "pause") w.state.halted = true

    if (action.op === "play") w.state.wanted = "playing"
    else if (action.op === "stop") w.state.wanted = "stopped"
    else if (action.op === "pause" && w.state.wanted === "playing") w.state.wanted = "paused"

    if (action.op === "mute" || action.op === "delete" || action.op === "loop") w.state.edited = true

    if (action.op === "seek") w.state.sought = true
    w.state.settled = action.op === "settle"
    w.hosts.playback.send(action)
  },
  check(w) {
    const snap = w.snapshots.playback
    const detail = () => [...snap.problems, ...snap.faults, ...snap.logged].join(" | ")

    // portable-playback-schedule.ts sends the source list it read before awaiting; position reports release meanwhile.
    if (snap.problems.some((problem) => problem.startsWith("released-send"))) knownBug("released-preparation-sent")
    assert(snap.problems.length === 0, "no-released-send", detail())
    // portable-paged-sources.ts loads pages unpinned, so a later page of the same load can evict one before the pin.

    if (snap.logged.some((line) => line.includes("(missing-page)"))) knownBug("loaded-page-evicted")
    assert(snap.faults.length === 0, "no-fault", detail())

    if (!w.state.settled) return

    if (w.state.wanted === "playing") {
      // hooks/playback-session-reconciliation.ts:97-99 disposes the session a pending Play is starting on.
      if (!snap.playing && w.state.edited) knownBug("edit-drops-pending-play")
      assert(snap.playing && snap.engineRunning, "play-kept", `a Play that was not stopped is not running (hook ${snap.playing}, engine ${snap.engineRunning}) ${detail()}`)
      // Play commits the last compiled state as applied (useTimelinePlayback.ts:393, :736), even one never published.

      if (snap.mismatch.length > 0 && w.state.edited && w.state.halted) knownBug("edit-lost-to-interrupted-adoption")
      assert(snap.mismatch.length === 0, "engine-matches-project", snap.mismatch.join(" | "))
    } else {
      // useTimelinePlayback.ts handlePause returns early while an earlier pause is in flight, so a newer Play survives it.
      if (snap.playing && w.state.wanted === "paused" && w.state.replayed) knownBug("pause-ignored-while-pause-in-flight")
      // useTimelinePlayback.ts:1319 rebuilds a refused locate with resumePlayback, without checking for a newer Pause.

      if (snap.playing && snap.logged.length === 0 && w.state.sought && w.state.edited) knownBug("locate-rebuild-resumes-after-pause")
      assert(!snap.playing && !snap.engineRunning, "stop-wins", `still running after ${w.state.wanted} (hook ${snap.playing}, engine ${snap.engineRunning})`)
    }
  },
})
