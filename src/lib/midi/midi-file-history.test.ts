import 'fake-indexeddb/auto'
import { expect, test } from 'bun:test'
import { getFunctionName } from 'convex/server'
import { z } from 'zod'
import { isJsonObject, type ClipCreateSnapshot, type JsonValue } from '@daw-browser/shared'
import type { Track } from '@daw-browser/timeline-core/types'
import { convexApi, convexClient } from '~/lib/convex'
import { buildLocalClip } from '~/lib/clip-create'
import { createLocalProject } from '~/lib/local-project-db'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { installFetch } from '~/test-support/install-fetch'
import { execRedo, execUndo } from '~/lib/undo/exec'
import type { HistoryEntry } from '~/lib/undo/types'
import { buildMidiFileImportSteps } from './midi-file-history'

// A drop of a three-track file on an audio lane: two clips on the first new track (a split track), one on the second.
// A fourth clip lands on an instrument lane that already existed.
const noop = () => undefined

const midi = (pitch: number): ClipCreateSnapshot['midi'] => ({ wave: 'sine', notes: [{ id: `n-${pitch}`, beat: 0, length: 1, pitch, velocity: 0.5 }] })

const snapshot = (name: string, startSec: number, pitch: number): ClipCreateSnapshot => (
  { name, startSec, duration: 2, color: 'clip-midi', midi: midi(pitch) }
)

const actions = (world: { tracks: Track[] }): Parameters<typeof execUndo>[1]['actions'] => ({
  insertLocalTrack: (track, index) => { world.tracks = world.tracks.toSpliced(index, 0, track) },
  removeLocalTrack: (trackId) => { world.tracks = world.tracks.filter((track) => track.id !== trackId) },
  insertLocalClip: (trackId, clip) => { world.tracks = world.tracks.map((track) => track.id === trackId ? { ...track, clips: [...track.clips, clip] } : track) },
  replaceLocalClip: noop,
  removeLocalClips: (ids) => {
    const removed = new Set(ids)
    world.tracks = world.tracks.map((track) => ({ ...track, clips: track.clips.filter((clip) => !removed.has(clip.id)) }))
  },
  commitClipMoves: noop,
  commitClipTiming: noop,
  commitClipAudioWarp: noop,
  commitClipFades: noop,
  commitClipMidi: noop,
  rescheduleChangedClips: noop,
  cancelTrackVolumeWrite: noop,
  cancelTrackRoutingWrite: noop,
  cancelTrackMixWrite: noop,
  applyTrackVolume: noop,
  applyTrackMixState: noop,
  applyTrackRouting: noop,
  applyTrackPatch: noop,
  applyAutomationEnvelope: noop,
})

const deps = (projectId: string, world: { tracks: Track[] }, entries: HistoryEntry[]): Parameters<typeof execUndo>[1] => ({
  convexClient,
  convexApi,
  getTracks: () => world.tracks,
  getHistoryEntries: () => entries,
  projectId,
  userId: 'user-1',
  persistLocalMix: noop,
  grantTrackWrite: noop,
  grantClipWrite: noop,
  actions: actions(world),
})

const runtimeTrack = (id: string, index: number, kind: Track['kind'], clips: Track['clips']): Track => (
  { id, historyRef: id, name: `Track ${index + 1}`, volume: 0.8, kind, channelRole: 'track', clips }
)

// As the import's history step makes them one.
const importEntry = (projectId: string, entries: HistoryEntry[]): HistoryEntry => {
  const [first, ...rest] = entries

  if (!first) throw new Error('Expected a step.')

  return rest.length === 0 ? first : { type: 'section-edit', projectId, data: { entries: [first, ...rest] } }
}

test('local project: one undo removes the clips and created tracks, one redo restores them with their notes, and it persists', async () => {
  const project = await createLocalProject('midi-file-history')
  const repository = createLocalTimelineRepository(project.id)
  const audio = await repository.createTrack({ kind: 'audio' })
  const lane = await repository.createTrack({ kind: 'instrument' })
  const first = await repository.createTrack({ kind: 'instrument' })
  const second = await repository.createTrack({ kind: 'instrument' })

  const created = [
    { track: lane, snap: snapshot('lane', 0, 60) },
    { track: first, snap: snapshot('a', 0, 61) },
    { track: first, snap: snapshot('a2', 2, 62) },
    { track: second, snap: snapshot('b', 0, 63) },
  ]

  const items = []

  for (const { track, snap } of created) {
    const row = await repository.createClip({ trackId: track.id, ...snap })
    items.push({ trackId: track.id, clipId: row.id, clip: { ...snap, historyRef: row.historyRef } })
  }

  const world = { tracks: [
    runtimeTrack(audio.id, 0, 'audio', []),
    runtimeTrack(lane.id, 1, 'instrument', []),
    runtimeTrack(first.id, 2, 'instrument', []),
    runtimeTrack(second.id, 3, 'instrument', []),
  ].map((track) => ({ ...track, historyRef: (track.id === audio.id ? audio : track.id === lane.id ? lane : track.id === first.id ? first : second).historyRef })) }

  const entry = importEntry(project.id, buildMidiFileImportSteps({ projectId: project.id, tracks: world.tracks, created: world.tracks.slice(2), items }))
  const entries = [entry]

  expect(entry.type).toBe('section-edit')

  const load = async () => {
    const snapshot = await createLocalTimelineRepository(project.id).loadSnapshot()

    return { tracks: snapshot.tracks.map((track) => track.id), clips: snapshot.clips.map((clip) => ({ name: clip.name, notes: clip.midi?.notes.map((note) => note.pitch) })).sort((a, b) => a.name.localeCompare(b.name)) }
  }

  const before = await load()
  expect(before.clips).toHaveLength(4)

  await execUndo(entry, deps(project.id, world, entries))
  const undone = await load()
  expect(undone.tracks).toEqual(before.tracks.filter((id) => id !== first.id && id !== second.id))
  expect(undone.tracks).toContain(lane.id)
  expect(undone.clips).toEqual([])

  await execRedo(entry, deps(project.id, world, entries))
  const redone = await load()
  expect(redone.tracks).toHaveLength(before.tracks.length)
  expect(redone.clips).toEqual(before.clips)
  expect(world.tracks.map((track) => track.clips.length)).toEqual([0, 1, 2, 1])
})

test('cloud project: the section replays child by child through the server and restores tracks and clips with their notes', async () => {
  const projectId = 'project-cloud-midi-import'
  const calls: string[] = []
  const serverTracks = new Set(['lane', 'new-1', 'new-2'])
  const serverClips = new Map<string, { trackId: string; pitch: number | undefined }>()
  let counter = 0

  const snaps = [
    { trackId: 'lane', id: 'clip-0', snap: snapshot('lane', 0, 60) },
    { trackId: 'new-1', id: 'clip-1', snap: snapshot('a', 0, 61) },
    { trackId: 'new-1', id: 'clip-2', snap: snapshot('a2', 2, 62) },
    { trackId: 'new-2', id: 'clip-3', snap: snapshot('b', 0, 63) },
  ]

  for (const { trackId, id, snap } of snaps) serverClips.set(id, { trackId, pitch: snap.midi?.notes[0]?.pitch })

  const originalMutation = convexClient.mutation

  Reflect.set(convexClient, 'mutation', async (reference: Parameters<typeof getFunctionName>[0], args: JsonValue) => {
    const name = getFunctionName(reference)
    calls.push(name)

    if (name === 'tracks:remove' && isJsonObject(args)) {
      serverTracks.delete(String(args.trackId))

      for (const [id, clip] of serverClips) if (clip.trackId === args.trackId) serverClips.delete(id)

      return { status: 'deleted' }
    }

    if (name === 'clips:removeMany' && isJsonObject(args) && Array.isArray(args.clipIds)) {
      const ids = args.clipIds.map(String)

      for (const id of ids) serverClips.delete(id)

      return { removedClipIds: ids, recoveries: [] }
    }

    // A restored track gets its mix and routing again.
    if (name === 'tracks:setVolume' || name === 'tracks:setMix' || name === 'tracks:setRouting') return { status: 'updated' }

    throw new Error(`Unexpected mutation ${name}`)
  })

  const restoreFetch = installFetch(async (_url, init) => {
    const body: JsonValue = JSON.parse(init?.body?.toString() ?? 'null')

    if (!isJsonObject(body) || !isJsonObject(body.payload)) throw new Error('Unexpected shared operation')
    calls.push(`shared:${body.kind}`)
    counter += 1

    if (body.kind === 'tracks.create') {
      const id = `created-track-${counter}`
      serverTracks.add(id)

      return new Response(JSON.stringify(id), { status: 200 })
    }

    if (body.kind === 'clips.create') {
      const id = `created-clip-${counter}`
      const notes = isJsonObject(body.payload.midi) && Array.isArray(body.payload.midi.notes) ? body.payload.midi.notes : []
      const [firstNote] = notes
      serverClips.set(id, { trackId: String(body.payload.trackId), pitch: z.object({ pitch: z.number() }).safeParse(firstNote).data?.pitch })

      return new Response(JSON.stringify(id), { status: 200 })
    }

    throw new Error(`Unexpected shared operation ${body.kind}`)
  })

  try {
    const world = { tracks: [
      runtimeTrack('lane', 0, 'instrument', []),
      runtimeTrack('new-1', 1, 'instrument', []),
      runtimeTrack('new-2', 2, 'instrument', []),
    ] }

    const entry = importEntry(projectId, buildMidiFileImportSteps({
      projectId,
      tracks: world.tracks,
      created: world.tracks.slice(1),
      items: snaps.map(({ trackId, id, snap }) => ({ trackId, clipId: id, clip: snap })),
    }))

    const entries = [entry]

    await execUndo(entry, deps(projectId, world, entries))
    expect([...serverTracks]).toEqual(['lane'])
    expect([...serverClips.keys()]).toEqual([])
    expect(calls.filter((name) => name === 'tracks:remove')).toHaveLength(2)

    calls.length = 0
    await execRedo(entry, deps(projectId, world, entries))
    expect(serverTracks.size).toBe(3)
    expect([...serverClips.values()].map((clip) => clip.pitch).sort()).toEqual([60, 61, 62, 63])
    expect(calls.filter((name) => name === 'shared:tracks.create')).toHaveLength(2)
    expect(calls.filter((name) => name === 'shared:clips.create')).toHaveLength(4)
    expect(world.tracks.map((track) => track.clips.length)).toEqual([1, 2, 1])
  } finally {
    Reflect.set(convexClient, 'mutation', originalMutation)
    restoreFetch()
  }
})

test('a drop that creates one clip on a lane is only that clip', () => {
  const track = runtimeTrack('lane', 0, 'instrument', [])
  const clip = snapshot('only', 0, 60)
  const entry = buildMidiFileImportSteps({ projectId: 'project-x', tracks: [track], created: [], items: [{ trackId: 'lane', clipId: 'c1', clip }] })

  expect(entry.map((child) => child.type)).toEqual(['clip-create'])
  expect(buildLocalClip({ id: 'c1', clip }).midi?.notes).toHaveLength(1)
})
