// Editing and undo: the real clip actions, range edits, split, automation writes, undo history and local control service
// over IndexedDB (fake-indexeddb). The callbacks below only mirror edits into the track list the hooks read, as the UI
// does. Run with `tear test --conditions browser`.
//
// Ways editing can fail, and the rule that catches each:
//   an edit changes the project but leaves nothing to undo, or two steps     one-undo-step
//   undo or redo lands on a project that never existed                       undo-exact, redo-exact, unwind
//   a refused edit still changes something                                   refused-changes-nothing
//   two clips end up on top of each other                                    no-overlap
//   a clip or automation lane outlives its track                             no-dangling
//   two edits that run at once lose or duplicate one of them                 no-overlap, unwind
import "./offline-socket"
import "fake-indexeddb/auto"
import { assert, choice, host, knownBug, test, type Choice } from "@anomaly/tear/mbt"
import { automationTargetKey, type AutomationEnvelope, type AutomationPoint } from "@daw-browser/shared"
import { createRoot, createSignal, flush } from "solid-js"
import { useTimelineClipActions } from "~/hooks/useTimelineClipActions"
import { useTimelineHistory } from "~/hooks/useTimelineHistory"
import { useTimelineSelectionState } from "~/hooks/useTimelineSelectionState"
import { convexApi, convexClient } from "~/lib/convex"
import { loadLocalAutomationEnvelopes } from "~/lib/local-automation"
import { createLocalProject } from "~/lib/local-project-db"
import { createTimelineAutomationWriteAdapter } from "~/lib/timeline-automation-write-adapter"
import { createLocalTimelineRepository } from "~/lib/timeline-repository/local-timeline-repository"
import type { RuntimeTrack } from "~/lib/timeline-runtime-types"
import { buildAutomationEnvelopeHistoryEntry } from "~/lib/undo/builders"

type Span = { tracks: "a" | "b" | "both"; start: number; length: number }

type Edit =
  | ({ op: "delete-range" | "duplicate-range" | "insert-time" | "delete-time" } & Span)
  | ({ op: "move-range"; to: number } & Span)
  | { op: "delete-clip" | "duplicate-clip"; track: "a" | "b"; index: number }
  | { op: "split"; track: "a" | "b"; sec: number }
  | { op: "automate"; track: "a" | "b"; sec: number; value: number }
  | { op: "delete-track"; track: "a" | "b" }

type Act = Edit | { op: "undo" } | { op: "redo" } | { op: "unwind" } | { op: "overlap"; first: Edit; second: Edit | { op: "undo" } }

// The project as a user sees it: ids are left out, since undo brings a clip or track back under a new one.
type Project = string

const round = (value: number) => Math.round(value * 1e6) / 1e6

type Pending = { op: Act["op"]; before: Project; pushed: number; notices: number }

const openApp = async () => {
  const problems: string[] = []
  const errors: string[] = []
  const realError = console.error

  console.error = (...parts) => { errors.push(parts.map((part) => part instanceof Error ? part.message : String(part)).join(" ")) }

  console.warn = () => {}

  console.debug = () => {}

  const project = await createLocalProject(`Tear ${crypto.randomUUID()}`)
  const repository = createLocalTimelineRepository(project.id)

  for (const name of ["a", "b"]) {
    const track = await repository.createTrack({ kind: "instrument", name })
    const offset = name === "a" ? 0 : 1

    for (const startSec of [offset, offset + 2, offset + 5]) {
      await repository.createClip({
        trackId: track.id, startSec, duration: 2, name: `${name}${startSec}`,
        midi: { wave: "sine", notes: [{ beat: 0, length: 1, pitch: 60, velocity: 1 }, { beat: 2, length: 1, pitch: 64, velocity: 1 }] },
      })
    }
  }

  const readRows = async () => {
    const snapshot = await repository.loadSnapshot()

    const tracks: RuntimeTrack[] = snapshot.tracks.map((track) => ({
      ...track,
      clips: snapshot.clips.filter((clip) => clip.trackId === track.id).map((clip) => ({ ...clip, buffer: null })),
    }))

    return { tracks, clips: snapshot.clips, envelopes: await loadLocalAutomationEnvelopes(project.id) }
  }

  const describe = (rows: Awaited<ReturnType<typeof readRows>>): Project => JSON.stringify(rows.tracks
    .toSorted((left, right) => left.name.localeCompare(right.name))
    .map((track) => ({
      name: track.name,
      clips: track.clips.toSorted((left, right) => left.startSec - right.startSec).map((clip) => (
        `${clip.name} ${round(clip.startSec)}+${round(clip.duration)} offset ${round(clip.midiOffsetBeats ?? 0)} pad ${round(clip.leftPadSec ?? 0)}`
      )),
      automation: rows.envelopes.flatMap((envelope) => envelope.target.kind === "track" && envelope.target.trackId === track.id
        ? [envelope.points.map((point) => `${round(point.timeSec)}=${round(point.value)}`).join(" ")]
        : []),
    })))

  const start = await readRows()

  const app = createRoot((dispose) => {
    const [tracks, setTracks] = createSignal<RuntimeTrack[]>(start.tracks)
    const [envelopes, setEnvelopes] = createSignal<AutomationEnvelope[]>(start.envelopes)
    const selection = useTimelineSelectionState({ projectId: () => project.id, tracks })
    const counters = { pushed: 0, moves: 0 }

    const reload = async () => {
      const rows = await readRows()
      setTracks(rows.tracks)
      setEnvelopes(rows.envelopes)
      flush()
    }

    const editTracks = (edit: (current: RuntimeTrack[]) => RuntimeTrack[]) => {
      setTracks(edit)
      flush()
    }

    const insertLocalClip = (trackId: string, clip: RuntimeTrack["clips"][number]) => editTracks((current) => current.map((track) => (
      track.id === trackId ? { ...track, clips: [...track.clips.filter((entry) => entry.id !== clip.id), clip] } : track
    )))

    const removeLocalClips = (clipIds: Iterable<string>) => {
      const removed = new Set(clipIds)
      editTracks((current) => current.map((track) => ({ ...track, clips: track.clips.filter((clip) => !removed.has(clip.id)) })))
    }

    const commitClipTiming = (clipId: string, patch: { startSec: number; duration: number }) => editTracks((current) => current.map((track) => (
      { ...track, clips: track.clips.map((clip) => clip.id === clipId ? { ...clip, ...patch } : clip) }
    )))

    const removeLocalTrack = (trackId: string) => editTracks((current) => current.filter((track) => track.id !== trackId))

    const applyAutomationEnvelope = (envelope: AutomationEnvelope | undefined, targetKey: string) => {
      setEnvelopes((current) => [...current.filter((entry) => entry.targetKey !== targetKey), ...(envelope ? [envelope] : [])])
      flush()
    }

    const history = useTimelineHistory({
      projectId: () => project.id,
      userId: () => "local",
      getTracks: tracks,
      convexClient,
      convexApi,
      grantTrackWrite: () => {},
      grantClipWrite: () => {},
      persistLocalMix: () => {},
      notify: (title, message) => { problems.push(`${title}: ${message}`) },
      getActions: () => ({
        // Mix, routing and warp changes are read back from the database after each step.
        commitClipMoves: () => {},
        commitClipAudioWarp: () => {},
        commitClipFades: () => {},
        commitClipMidi: () => {},
        applyTrackVolume: () => {},
        applyTrackMixState: () => {},
        applyTrackRouting: () => {},
        applyTrackPatch: () => {},
        replaceLocalClip: insertLocalClip,
        insertLocalClip,
        removeLocalClips,
        commitClipTiming,
        removeLocalTrack,
        applyAutomationEnvelope,
        insertLocalTrack: (track) => editTracks((current) => [...current, track]),
        rescheduleChangedClips: () => {},
        cancelTrackVolumeWrite: () => {},
        cancelTrackRoutingWrite: () => {},
        cancelTrackMixWrite: () => {},
        refreshLocalTimeline: reload,
      }),
    })

    const historyPush: typeof history.pushHistory = (entry, mergeKey, mergeWindowMs) => {
      counters.pushed += 1

      // A time command's step wraps the range move it committed, unlike any other edit's.
      if (entry.type === "section-edit" && entry.data.entries.some((child) => child.type === "control-range-delete")) counters.moves += 1
      history.pushHistory(entry, mergeKey, mergeWindowMs)
    }

    const actions = useTimelineClipActions({
      tracks,
      displayTrackIds: () => tracks().map((track) => track.id),
      insertLocalClip,
      removeLocalClips,
      commitClipTiming,
      commitClipAudioWarp: () => {},
      removeLocalTrack,
      canWriteClip: () => true,
      canWriteTrack: () => true,
      selection,
      setPendingDeleteTrackId: () => {},
      setConfirmOpen: () => {},
      projectId: () => project.id,
      userId: () => "local",
      convexClient,
      convexApi,
      audioBufferCache: {
        getBuffer: () => undefined, hasMedia: () => false, getMediaStatus: () => undefined, preload: async () => undefined,
        writer: { storeBuffer: () => {}, storeBuffers: () => {}, removeBuffer: () => {} },
      },
      bpm: () => 120,
      timeSignature: () => ({ numerator: 4, denominator: 4 }),
      playheadSec: () => 0,
      gridEnabled: () => false,
      gridDenominator: () => 4,
      historyPush,
      automationEnvelopes: envelopes,
      sidechainRoutes: () => [],
      applyAutomationEnvelope,
      refreshLocalTimeline: reload,
      notify: (title, message) => { problems.push(`${title}: ${message}`) },
    })

    return { actions, history, selection, historyPush, tracks, envelopes, applyAutomationEnvelope, reload, counters, dispose }
  })

  flush()
  const initial = describe(start)

  return {
    ...app, projectId: project.id, initial, readRows, describe, problems, errors,
    undo: new Array<{ before: Project; after: Project }>(),
    redo: new Array<{ before: Project; after: Project }>(),
    // False once two edits have overlapped: their undo order is whichever finished first.
    ordered: true,
    pending: new Array<Pending>(),
    violations: new Array<string>(),
    restoreConsole: () => { console.error = realError },
  }
}

type App = Awaited<ReturnType<typeof openApp>>

const automate = async (app: App, trackId: string, edit: { sec: number; value: number }) => {
  const target: AutomationEnvelope["target"] = { kind: "track", trackId }
  const targetKey = automationTargetKey(target, "volume")
  const before = app.envelopes().find((envelope) => envelope.targetKey === targetKey)
  const points = (before?.points ?? []).filter((point) => point.timeSec !== edit.sec)

  const point: AutomationPoint = { id: `p${edit.sec}`, timeSec: edit.sec, value: edit.value, interpolation: "linear" }

  const after: AutomationEnvelope = {
    id: targetKey, projectId: app.projectId, target, targetKey, parameterId: "volume", enabled: true, updatedAt: 1,
    points: [...points, point].toSorted((left, right) => left.timeSec - right.timeSec),
  }

  await createTimelineAutomationWriteAdapter({ projectId: app.projectId, userId: "local", basisTempoBpm: 120 }).setEnvelope(after)
  app.historyPush(buildAutomationEnvelopeHistoryEntry({ projectId: app.projectId, before: before ?? null, after, basisTempoBpm: 120 }))
  app.applyAutomationEnvelope(after, targetKey)
}

const runEdit = async (app: App, edit: Edit) => {
  const { actions, selection } = app
  const ids = new Map(app.tracks().map((track) => [track.name, track.id]))

  if ("start" in edit) {
    const trackIds = (edit.tracks === "both" ? ["a", "b"] : [edit.tracks]).flatMap((name) => ids.get(name) ?? [])

    if (trackIds.length === 0) return
    const range = { startSec: edit.start, endSec: edit.start + edit.length, trackIds, primaryTrackId: trackIds[0] ?? null }
    selection.selectTimeRange(range)
    flush()

    if (edit.op === "delete-range") await actions.deleteTimelineSelection()
    else if (edit.op === "duplicate-range") await actions.duplicateTimelineSelection()
    else if (edit.op === "move-range") await actions.moveTimelineRange(range, edit.to)
    else {
      // The command returns before it saves. It is over once it leaves an undo step or says why not; one with nothing
      // to do leaves neither, so the wait is bounded.
      const { moves } = app.counters
      const notices = app.problems.length
      actions.runTimeCommand(edit.op === "insert-time" ? "insert-silence" : "delete")

      for (let turn = 0; turn < 3000 && app.counters.moves === moves && app.problems.length === notices; turn += 1) {
        await new Promise(setImmediate)
      }
    }

    return
  }

  const trackId = ids.get(edit.track)
  const track = app.tracks().find((entry) => entry.id === trackId)

  if (!trackId || !track) return

  if ("index" in edit) {
    const clip = track.clips.toSorted((left, right) => left.startSec - right.startSec)[edit.index]

    if (!clip) return
    selection.clearTimeRange()
    selection.selectClipGroup({ trackId, clipIds: [clip.id] })
    flush()
    await (edit.op === "delete-clip" ? actions.deleteSelectedClips() : actions.duplicateSelectedClips())
  } else if ("value" in edit) {
    await automate(app, trackId, edit)
  } else if (edit.op === "split") {
    selection.clearTimeRange()
    selection.setInsertMarker({ sec: edit.sec, trackIds: [trackId] })
    flush()
    await actions.splitTimelineSelection()
  } else if (edit.op === "delete-track") {
    await actions.performDeleteTrack(trackId)
  }
}

const expectProject = (app: App, rule: string, actual: Project, expected: Project) => {
  if (actual !== expected) app.violations.push(`${rule}: expected ${expected} got ${actual}`)
}

// Steps back or forward until the history has nothing more, or `limit` steps. Answers how many it took.
const walk = async (app: App, direction: "Undo" | "Redo", limit: number) => {
  for (let step = 0; step < limit; step += 1) {
    flush()

    if (!(direction === "Undo" ? app.history.canUndo() : app.history.canRedo())) return step
    await (direction === "Undo" ? app.history.handleUndo() : app.history.handleRedo())
    await app.reload()
  }

  return limit
}

const editsHost = host<App, Act, null, { violations: string[] }>({
  open: openApp,
  async act(app, action) {
    const before = app.describe(await app.readRows())
    app.pending.push({ op: action.op, before, pushed: app.counters.pushed, notices: app.problems.length })

    if (action.op === "undo") await app.history.handleUndo()
    else if (action.op === "redo") await app.history.handleRedo()
    else if (action.op === "unwind") {
      const steps = await walk(app, "Undo", 40)
      expectProject(app, "unwind-undo", app.describe(await app.readRows()), app.initial)
      await walk(app, "Redo", steps)
      expectProject(app, "unwind-redo", app.describe(await app.readRows()), before)
    } else if (action.op === "overlap") {
      const errorsBefore = app.errors.length
      const second = action.second

      await Promise.all([
        runEdit(app, action.first),
        second.op === "undo" ? app.history.handleUndo() : runEdit(app, second),
      ])
      app.ordered = false
      // Two commands racing may refuse one of them, which the user is told. What must hold is the project's shape.
      app.errors.splice(errorsBefore, app.errors.length - errorsBefore,
        ...app.errors.slice(errorsBefore).filter((error) => !error.startsWith("[Timeline]")))
    } else await runEdit(app, action)

    return null
  },
  // Runs once the app is quiet, so a command that returns before it saves has saved by now.
  async settle(app) {
    const pending = app.pending.pop()

    if (!pending) return
    await app.reload()
    const rows = await app.readRows()
    const after = app.describe(rows)
    const changed = after !== pending.before
    const pushed = app.counters.pushed - pending.pushed

    for (const track of rows.tracks) {
      const clips = track.clips.toSorted((left, right) => left.startSec - right.startSec)

      clips.forEach((clip, index) => {
        const next = clips[index + 1]

        if (next && next.startSec < clip.startSec + clip.duration - 1e-6) app.violations.push(`no-overlap: ${after}`)
      })
    }

    const trackIds = new Set(rows.tracks.map((track) => track.id))

    if (rows.clips.some((clip) => !trackIds.has(clip.trackId))
      || rows.envelopes.some((envelope) => envelope.target.kind === "track" && !trackIds.has(envelope.target.trackId))) {
      app.violations.push(`no-dangling: ${after}`)
    }

    if (pending.op === "unwind" || pending.op === "overlap") return

    if (pending.op === "undo" || pending.op === "redo") {
      if (!app.ordered) return
      const [from, to] = pending.op === "undo" ? [app.undo, app.redo] : [app.redo, app.undo]
      const entry = from.pop()

      if (!entry) expectProject(app, `${pending.op}-exact`, after, pending.before)
      else {
        expectProject(app, `${pending.op}-exact`, after, pending.op === "undo" ? entry.before : entry.after)
        to.push(entry)
      }

      return
    }

    if (app.problems.length > pending.notices && changed) app.violations.push(`refused-changes-nothing: ${app.problems.at(-1)} | ${after}`)

    if (changed && pushed !== 1) app.violations.push(`one-undo-step: ${pushed} undo steps for ${pending.before} -> ${after}`)

    if (pushed > 0) {
      app.undo.push({ before: pending.before, after })
      app.redo = []
    }
  },
  observe: (app) => ({ violations: [...app.violations, ...app.errors.map((error) => `no-error: ${error}`)] }),
  close(app) {
    app.dispose()
    app.restoreConsole()
  },
})

const spans: Span[] = [
  { tracks: "a", start: 1, length: 2 },
  { tracks: "a", start: 2, length: 2 },
  { tracks: "b", start: 2, length: 1 },
  { tracks: "both", start: 1, length: 1 },
  { tracks: "both", start: 2, length: 3 },
  { tracks: "both", start: 4, length: 4 },
]

const edits: Edit[] = [
  ...spans.map((span): Edit => ({ op: "delete-range", ...span })),
  ...spans.map((span): Edit => ({ op: "duplicate-range", ...span })),
  ...spans.flatMap((span): Edit[] => [{ op: "move-range", ...span, to: 0 }, { op: "move-range", ...span, to: 3 }]),
  { op: "insert-time", tracks: "both", start: 1, length: 1 },
  { op: "insert-time", tracks: "both", start: 2, length: 2 },
  { op: "delete-time", tracks: "both", start: 1, length: 2 },
  { op: "delete-time", tracks: "both", start: 3, length: 1 },
  { op: "delete-clip", track: "a", index: 0 },
  { op: "delete-clip", track: "b", index: 1 },
  { op: "duplicate-clip", track: "a", index: 0 },
  { op: "duplicate-clip", track: "a", index: 2 },
  { op: "split", track: "a", sec: 1 },
  { op: "split", track: "a", sec: 3 },
  { op: "split", track: "b", sec: 2 },
  { op: "automate", track: "a", sec: 0, value: 0.5 },
  { op: "automate", track: "a", sec: 2, value: 1.5 },
  { op: "automate", track: "a", sec: 3, value: 0.25 },
  { op: "automate", track: "b", sec: 2, value: 1 },
  { op: "delete-track", track: "a" },
  { op: "delete-track", track: "b" },
]

type State = {
  // A range edit or split ran, which gives the pieces it creates new ids again when redone.
  cut: boolean
  cutThenDeleted: boolean
  racedUndo: boolean
}

export default test<Act, State, { edits: typeof editsHost }>({
  id: "edits",
  maxSteps: 8,
  hosts: { edits: editsHost },
  state: () => ({ cut: false, cutThenDeleted: false, racedUndo: false }),
  choices(): Choice<Act>[] {
    return [
      ...edits.map((edit) => choice<Act>(edit, 4)),
      choice<Act>({ op: "undo" }, 56),
      choice<Act>({ op: "redo" }, 28),
      choice<Act>({ op: "unwind" }, 16),
      ...edits.filter((_, index) => index % 4 === 0).flatMap((first) => [
        choice<Act>({ op: "overlap", first, second: { op: "undo" } }, 1),
        choice<Act>({ op: "overlap", first, second: { op: "delete-range", tracks: "both", start: 1, length: 2 } }, 1),
        choice<Act>({ op: "overlap", first, second: { op: "split", track: "a", sec: 3 } }, 1),
      ]),
    ]
  },
  act(w, action) {
    if (action.op === "delete-clip" && w.state.cut) w.state.cutThenDeleted = true

    if (action.op === "split" || action.op === "move-range" || action.op === "delete-range") w.state.cut = true

    if (action.op === "overlap" && action.second.op === "undo") w.state.racedUndo = true
    w.hosts.edits.send(action)
  },
  check(w) {
    const { violations } = w.snapshots.edits

    // planner.ts:1736 restores a deleted clip under a new id, and the earlier step that trimmed it still looks for the old one.
    if (violations.some((violation) => violation.includes("Recovery state has drifted"))) knownBug("undo-refused-after-clip-restored")
    const [violation] = violations

    // exec.ts:698 redoes a clip delete by the id recorded at undo time, which a redone range edit no longer uses.
    if (w.state.cutThenDeleted && violations.some((entry) => /^(redo-exact|unwind-redo):/.test(entry))) knownBug("redo-misses-deleted-piece")

    // Clip edits never call history.trackEdit, so an undo does not wait for one that is still saving.
    if (w.state.racedUndo && violations.some((entry) => entry.startsWith("no-overlap:"))) knownBug("undo-races-unsaved-edit")

    assert(violation === undefined, violation?.slice(0, violation.indexOf(":")) || "edits-hold", violation ?? "")
  },
})
