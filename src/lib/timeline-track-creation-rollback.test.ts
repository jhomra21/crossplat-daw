import { expect, test } from 'bun:test'
import 'fake-indexeddb/auto'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { toLocalTimelineTrack } from '~/lib/timeline-repository/track-row-adapter'
import { convexApi, convexClient } from '~/lib/convex'
import { setLocalEffect, listLocalEffects, setLocalEffectInstance } from '~/lib/local-effects'
import { AUDIO_EFFECT_CONTRACTS, createDefaultArpeggiatorParams, createDefaultSynthParams, type TrackInstrumentParams } from '@daw-browser/shared'
import { createClipDragPersistence } from './clip-drag-persistence'
import { finalizeAutoCreatedTrackFailure } from './track-recording-target'
import type { HistoryEntry } from './undo/types'
import { applyCreatedTrackInsertion, removeCreatedTrack } from './timeline-track-creation-rollback'

const synth: TrackInstrumentParams = { kind: 'synth', instanceId: 'instrument:dropped', params: createDefaultSynthParams() }
const arpeggiator = createDefaultArpeggiatorParams()

const createdTrack = async () => {
  const projectId = `project:track-rollback-${crypto.randomUUID()}`
  const repository = createLocalTimelineRepository(projectId)
  const other = await repository.createTrack({ id: 'other-track', kind: 'audio' })
  const track = toLocalTimelineTrack(await repository.createTrack({ id: 'created-track', kind: 'instrument', color: '#336699' }))
  const removed: string[] = []

  const fail = async <Result>(whileInserting: () => Promise<Result>) => await applyCreatedTrackInsertion({
    projectId,
    track,
    devices: () => ({ instrument: synth, arpeggiator }),
    apply: async () => {
      await setLocalEffect(projectId, track.id, 'instrument', synth)
      await setLocalEffect(projectId, track.id, 'arp', arpeggiator)
      await whileInserting()

      return false
    },
    removeCreatedTrack: (id, created, devices) => removeCreatedTrack({
      projectId: id, track: created, devices, userId: undefined, convexClient, convexApi, removeLocalTrack: (trackId) => { removed.push(trackId) },
    }),
  })

  const stored = async () => ({
    tracks: (await repository.loadSnapshot()).tracks.map((row) => row.id),
    clips: (await repository.loadSnapshot()).clips.map((row) => row.name),
    devices: (await listLocalEffects(projectId)).map((row) => row.effect).sort(),
  })

  return { projectId, repository, other, track, removed, fail, stored }
}

type World = Awaited<ReturnType<typeof createdTrack>>

test('a failed insertion takes back the devices it added together with the track', async () => {
  const world = await createdTrack()

  expect(await world.fail(async () => {})).toBe('removed')
  expect(await world.stored()).toEqual({ tracks: [world.other.id], clips: [], devices: [] })
  expect(world.removed).toEqual([world.track.id])
})

test('a track that only moved in the order is still removed', async () => {
  const world = await createdTrack()

  expect(await world.fail(() => world.repository.createTrack({ index: 0, kind: 'audio' }))).toBe('removed')
})

test('a successful insertion is kept, and one that throws is taken back', async () => {
  const world = await createdTrack()
  const calls: string[] = []

  const run = (apply: () => boolean) => applyCreatedTrackInsertion({
    projectId: world.projectId, track: world.track, devices: () => ({}), apply,
    removeCreatedTrack: async (_projectId, track) => {
      calls.push(track.id)

      return true
    },
  })

  expect(await run(() => true)).toBe('applied')
  expect(calls).toEqual([])
  expect(await run(() => { throw new Error('insert failed') })).toBe('removed')
  expect(calls).toEqual([world.track.id])
})

const update = (patch: Omit<Parameters<World['repository']['updateTrack']>[0], 'trackId'>) => (
  (world: World) => world.repository.updateTrack({ trackId: world.track.id, ...patch })
)

// Every change of the user's keeps the track, with the devices the insertion had already saved.
const uses = {
  'a clip': (world: World) => world.repository.createClip({ trackId: world.track.id, name: 'Mine', startSec: 0, duration: 1 }),
  'an effect': (world: World) => setLocalEffectInstance(world.projectId, world.track.id, 'gate', AUDIO_EFFECT_CONTRACTS.gate.createDefaultParams(), { instanceId: 'gate-1' }),
  'another instrument': (world: World) => setLocalEffect(world.projectId, world.track.id, 'instrument', { ...synth, instanceId: 'instrument:chosen' }),
  'an instrument knob': (world: World) => setLocalEffect(world.projectId, world.track.id, 'instrument', { ...synth, params: { ...synth.params, gain: 0.123 } }),
  'an arpeggiator knob': (world: World) => setLocalEffect(world.projectId, world.track.id, 'arp', { ...arpeggiator, gate: 0.123 }),
  'a name': update({ name: 'Mine' }),
  'a color': update({ color: '#ff0000' }),
  'the volume': update({ volume: 0.3 }),
  'the pan': update({ pan: 0.4 }),
  mute: update({ muted: true }),
  solo: update({ soloed: true }),
  'a group': async (world: World) => {
    const group = await world.repository.createTrack({ kind: 'audio', channelRole: 'group' })
    await world.repository.updateTrack({ trackId: world.track.id, groupId: group.id })
  },
  'an output': async (world: World) => {
    const group = await world.repository.createTrack({ kind: 'audio', channelRole: 'group' })
    await world.repository.updateTrack({ trackId: world.track.id, outputTargetId: group.id })
  },
  'an outgoing send': async (world: World) => {
    const target = await world.repository.createTrack({ kind: 'audio', channelRole: 'return' })
    await world.repository.updateTrack({ trackId: world.track.id, sends: [{ targetId: target.id, amount: 0.5 }] })
  },
}

for (const [name, use] of Object.entries(uses)) {
  test(`a failed insertion keeps a track with ${name} of the user's`, async () => {
    const world = await createdTrack()

    expect(await world.fail(async () => { await use(world) })).toBe('kept')
    const { tracks, devices } = await world.stored()
    expect(tracks).toContain(world.track.id)
    expect(devices).toEqual(expect.arrayContaining(['arp', 'instrument']))
    expect(world.removed).toEqual([])
  })
}

const noop = () => undefined

test('a canceled clip drag removes the track it made only while the user has not changed it', async () => {
  for (const renamed of [false, true]) {
    const { projectId, repository, removed } = await createdTrack()

    const drag = createClipDragPersistence({
      projectId: () => projectId, userId: () => 'local', convexClient, convexApi, insertLocalTrack: noop, removeLocalTrack: (id) => { removed.push(id) }, placementTracks: () => [],
    })

    const trackId = await drag.createTrackForDrag('audio', () => true)

    if (!trackId) throw new Error('Expected a created track.')

    if (renamed) await repository.updateTrack({ trackId, name: 'Mine' })
    await drag.deleteEmptyTrack(trackId, { projectId, userId: 'local' })

    expect((await repository.loadSnapshot()).tracks.some((row) => row.id === trackId)).toBe(renamed)
    expect(removed).toEqual(renamed ? [] : [trackId])
  }
})

test('a recording that failed removes the track it made only while the user has not changed it', async () => {
  for (const renamed of [false, true]) {
    const { projectId, repository, track, other, removed } = await createdTrack()
    const pushed: HistoryEntry[] = []

    if (renamed) await repository.updateTrack({ trackId: track.id, name: 'Mine' })
    await finalizeAutoCreatedTrackFailure({
      track, tracks: [toLocalTimelineTrack(other), track], projectId, userId: 'local', convexClient, convexApi,
      historyPush: (entry) => { pushed.push(entry) }, removeLocalTrack: (id) => { removed.push(id) }, clearRecordArmForTrack: noop, emit: noop,
    })

    expect((await repository.loadSnapshot()).tracks.some((row) => row.id === track.id)).toBe(renamed)
    expect(removed).toEqual(renamed ? [] : [track.id])
    expect(pushed.map((entry) => entry.type === 'track-create' && entry.data.index)).toEqual(renamed ? [1] : [])
  }
})
