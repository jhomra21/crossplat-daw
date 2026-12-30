// What a clip drag shows and plays while it runs. Ways it can go wrong: the dragged clip keeps old data or an old place, a
// cancelled drag leaves it moved, a clip dragged to another track is lost or shown twice, a buffer or a project change that
// lands during the drag is missed, a copy preview or a freeze disappears, clips that did not move are built again, and the
// dragged clip hides behind one that starts at the same time.
import { afterEach, expect, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'

import { useTimelineResolvedModel } from './useTimelineResolvedModel'
import type { ClipTimelinePatch } from '~/lib/resolve-timeline-tracks'
import type { TimelineSnapshot } from '~/lib/timeline-repository/types'
import type { RuntimeClip } from '~/lib/timeline-runtime-types'

const row = { createdAt: 1, updatedAt: 1 }

const trackRow = (id: string, index: number): TimelineSnapshot['tracks'][number] => ({
  ...row, id, historyRef: id, name: id, index, volume: 1, muted: false, soloed: false, kind: 'instrument', channelRole: 'track', sends: [],
})

const clipRow = (id: string, trackId: string, startSec: number): TimelineSnapshot['clips'][number] => ({
  ...row, id, trackId, historyRef: id, name: id, color: '#fff', startSec, duration: 1,
  midi: { wave: 'sine', notes: [{ id: `${id}-note`, beat: 0, length: 1, pitch: 60, velocity: 0.8 }] },
})

const project: TimelineSnapshot = {
  projectId: 'local_project-drag',
  tracks: [trackRow('one', 0), trackRow('two', 1)],
  clips: [clipRow('a', 'one', 0), clipRow('b', 'one', 4), clipRow('c', 'two', 2)],
}

let teardown = () => {}

afterEach(() => teardown())

const setup = () => createRoot((dispose) => {
  teardown = dispose
  const [snapshot, setSnapshot] = createSignal<TimelineSnapshot | null>(project)
  const [drafts, setDrafts] = createSignal(new Map<string, ClipTimelinePatch>())
  const [previews, setPreviews] = createSignal(new Map<string, RuntimeClip[]>())
  const [bufferVersion, setBufferVersion] = createSignal(0)
  const ready = new Set<string>()

  const model = useTimelineResolvedModel({
    projectId: () => project.projectId, fullViewData: () => undefined, localSnapshot: snapshot, syncMix: () => false,
    writableTrackIds: () => new Set(), serverTrackState: () => null, localMixByTrackId: () => ({}),
    pendingSharedTrackVolumes: () => new Map(), pendingSharedTrackPans: () => new Map(), pendingSharedTrackRouting: () => new Map(),
    pendingSharedTrackMix: () => new Map(),
    projection: { pendingTrackEntriesById: () => new Map(), removedTrackIds: () => new Set(), pendingTrackLocksById: () => new Map(),
      pendingClipCreatesById: () => new Map(), removedClipIds: () => new Set(), committedClipEditsById: () => new Map(),
      draftClipEditsById: drafts, previewClipsByTrackId: previews },
    identity: { trackHistoryRefsById: () => new Map(), trackNamesByHistoryRef: () => new Map(), clipHistoryRefsById: () => new Map(),
      rememberTrackProjection: () => {}, rememberClipHistoryRef: () => {} },
    buffers: { getBuffer: () => undefined, hasMedia: (clipId) => ready.has(clipId), getMediaStatus: () => undefined }, bufferVersion,
  })

  const placed = () => model.renderTracks().map((track) => [track.id, track.clips.map((clip) => `${clip.id}@${clip.startSec}`)])
  const clip = (id: string) => model.renderTracks().flatMap((track) => track.clips).find((entry) => entry.id === id)

  return { model, placed, clip, ready,
    setSnapshot: (next: TimelineSnapshot) => { setSnapshot(next); flush() },
    drag: (moves: Record<string, ClipTimelinePatch>) => { setDrafts(new Map(Object.entries(moves))); flush() },
    preview: (clips: Record<string, RuntimeClip[]>) => { setPreviews(new Map(Object.entries(clips))); flush() },
    bufferArrived: () => { setBufferVersion((version) => version + 1); flush() } }
})

test('a drag step moves its clip and leaves every other clip, and the notes of the moved one, as they were', () => {
  const { clip, drag, model, placed } = setup()
  const before = { a: clip('a'), b: clip('b'), two: model.renderTracks()[1] }
  drag({ a: { trackId: 'one', startSec: 6 } })

  expect(placed()).toEqual([['one', ['b@4', 'a@6']], ['two', ['c@2']]])
  expect(clip('b')).toBe(before.b)
  expect(model.renderTracks()[1]).toBe(before.two)
  expect(clip('a')?.midi).toBe(before.a?.midi)
  expect(before.a?.startSec).toBe(0)
})

test('a clip dragged to another track is there once, and a cancelled drag puts everything back', () => {
  const { drag, model, placed } = setup()
  const before = model.renderTracks()
  drag({ a: { trackId: 'two', startSec: 1 } })
  expect(placed()).toEqual([['one', ['b@4']], ['two', ['a@1', 'c@2']]])
  drag({ a: { trackId: 'two', startSec: 3 }, b: { trackId: 'two', startSec: 0 } })
  expect(placed()).toEqual([['one', []], ['two', ['b@0', 'c@2', 'a@3']]])
  drag({})
  expect(model.renderTracks()).toBe(before)
})

test('a dragged clip comes after, so is drawn over, a clip that starts at the same time', () => {
  const { drag, placed } = setup()
  drag({ a: { trackId: 'one', startSec: 4 } })
  expect(placed()).toEqual([['one', ['b@4', 'a@4']], ['two', ['c@2']]])
  drag({ b: { trackId: 'one', startSec: 0 } })
  expect(placed()).toEqual([['one', ['a@0', 'b@0']], ['two', ['c@2']]])
  drag({ b: { trackId: 'two', startSec: 2 }, a: { trackId: 'two', startSec: 2 } })
  expect(placed()).toEqual([['one', []], ['two', ['c@2', 'a@2', 'b@2']]])
})

test('a draft for a clip or a track that is not there changes nothing', () => {
  const { drag, placed } = setup()
  drag({ gone: { startSec: 1 }, a: { trackId: 'gone', startSec: 9 } })
  expect(placed()).toEqual([['one', ['a@0', 'b@4']], ['two', ['c@2']]])
})

test('a project change and a buffer that arrive during a drag show at once', () => {
  const { bufferArrived, clip, drag, placed, ready, setSnapshot } = setup()
  drag({ a: { startSec: 6 } })
  setSnapshot({ ...project, clips: [{ ...clipRow('a', 'one', 0), gain: 0.5 }, clipRow('b', 'one', 5), clipRow('c', 'two', 2)] })
  expect(placed()).toEqual([['one', ['b@5', 'a@6']], ['two', ['c@2']]])
  expect(clip('a')?.gain).toBe(0.5)
  ready.add('a')
  bufferArrived()
  expect(clip('a')).toMatchObject({ startSec: 6, mediaReady: true })
})

test('a copy drag shows its previews beside the drafts, with the media they have by then', () => {
  const { bufferArrived, clip, drag, model, placed, preview, ready } = setup()
  const source = clip('c')

  if (!source) throw new Error('The project has no clip c.')

  preview({ one: [{ ...source, id: 'copy', startSec: 1 }] })
  drag({ b: { startSec: 7 } })
  expect(placed()).toEqual([['one', ['a@0', 'copy@1', 'b@7']], ['two', ['c@2']]])
  expect(model.placementTracks()[0]?.clips.map((entry) => entry.id)).toEqual(['a', 'b'])
  ready.add('copy')
  bufferArrived()
  expect(clip('copy')?.mediaReady).toBe(true)
  preview({})
  expect(clip('copy')).toBeUndefined()
})
