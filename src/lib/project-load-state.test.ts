import { expect, test } from "bun:test"
import { readProjectLoadState, type LoadStateTrack } from "./project-load-state"

type ClipState = { sourceAssetKey?: string; midi?: boolean; mediaReady?: boolean; mediaStatus?: "missing" | "permission-denied" }

const tracksOf = (...clips: ClipState[]): LoadStateTrack[] => [{
  clips: clips.map((clip, index) => ({
    sourceAssetKey: "sourceAssetKey" in clip ? clip.sourceAssetKey : `asset-${index}`,
    midi: clip.midi ? {} : undefined,
    mediaReady: clip.mediaReady ?? false,
    mediaStatus: clip.mediaStatus,
  })),
}]

const base = { timelineLoaded: true, tracks: tracksOf(), target: "web" as const, previewSettled: false, lifecycleReady: true, scope: "p\u00001", dismissedScope: undefined }

test("a timeline that has not been applied is still opening", () => {
  expect(readProjectLoadState({ ...base, timelineLoaded: false })).toEqual({ ready: false, phase: "opening", done: 0, total: 0 })
})

test("audio clips without media are counted as pending", () => {
  const tracks = tracksOf({ mediaReady: true }, { mediaReady: true }, {}, {})

  expect(readProjectLoadState({ ...base, tracks })).toEqual({ ready: false, phase: "loading-audio", done: 2, total: 4 })
})

test("missing and permission-denied media count as done", () => {
  const tracks = tracksOf({ mediaStatus: "missing" }, { mediaStatus: "permission-denied" }, { mediaReady: true })

  expect(readProjectLoadState({ ...base, tracks })).toEqual({ ready: true, phase: "ready", done: 3, total: 3 })
})

test("MIDI clips and clips without a source are ignored", () => {
  const tracks = tracksOf({ midi: true }, { sourceAssetKey: undefined })

  expect(readProjectLoadState({ ...base, tracks })).toEqual({ ready: true, phase: "ready", done: 0, total: 0 })
})

test("a project with no clips is ready once loaded", () => {
  expect(readProjectLoadState(base).ready).toBe(true)
})

test("a desktop project waits for its first paused preview to settle", () => {
  expect(readProjectLoadState({ ...base, target: "mac" })).toEqual({ ready: false, phase: "preparing-engine", done: 0, total: 0 })
  expect(readProjectLoadState({ ...base, target: "mac", previewSettled: true }).ready).toBe(true)
})

test("a failed native host does not hold the gate", () => {
  expect(readProjectLoadState({ ...base, target: "mac", lifecycleReady: false }).ready).toBe(true)
})

test("audio still loading is reported before the engine step", () => {
  expect(readProjectLoadState({ ...base, target: "mac", tracks: tracksOf({}) }).phase).toBe("loading-audio")
})

test("dismissing opens the project for that scope only", () => {
  const tracks = tracksOf({})

  expect(readProjectLoadState({ ...base, tracks, dismissedScope: base.scope }).ready).toBe(true)
  expect(readProjectLoadState({ ...base, tracks, dismissedScope: base.scope, scope: "p\u00002" }).ready).toBe(false)
})
