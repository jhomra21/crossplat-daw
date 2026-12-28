import { expect, test } from 'bun:test'
import 'fake-indexeddb/auto'
import { buildTimelineTrackRow } from '~/lib/timeline-repository/track-row-builder'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { toLocalTimelineTrack } from '~/lib/timeline-repository/track-row-adapter'
import { setLocalEffect, listLocalEffects, setLocalEffectInstance } from '~/lib/local-effects'
import { AUDIO_EFFECT_CONTRACTS, createDefaultSynthParams, type TrackInstrumentParams } from '@daw-browser/shared'
import { applyCreatedTrackInsertion } from './timeline-track-creation-rollback'

test('rolls back a failed local insertion in persistence and projection', async () => {
  const projectId = `project:track-rollback-${crypto.randomUUID()}`
  const repository = createLocalTimelineRepository(projectId)
  const row = await repository.createTrack({ id: 'created-track', kind: 'audio' })
  const track = toLocalTimelineTrack(row)
  const removed: string[] = []

  expect(await applyCreatedTrackInsertion({
    projectId,
    track,
    isCurrentProject: () => true,
    devices: {},
    apply: () => false,
    removeLocalTrack: (trackId) => removed.push(trackId),
    removeCloudTrack: async () => {
      throw new Error('cloud rollback should not run')
    },
  })).toBe(false)

  expect(removed).toEqual([track.id])
  expect((await repository.loadSnapshot()).tracks).toEqual([])
})

test('rolls back a failed cloud insertion without touching unrelated tracks', async () => {
  const track = toLocalTimelineTrack(buildTimelineTrackRow({
    id: 'created-cloud-track',
    index: 0,
    timestamp: 1,
  }))

  const removed: string[] = []

  expect(await applyCreatedTrackInsertion({
    projectId: 'cloud-project',
    track,
    isCurrentProject: () => true,
    devices: {},
    apply: async () => {
      throw new Error('insert failed')
    },
    removeLocalTrack: (trackId) => removed.push(trackId),
    removeCloudTrack: async (removedTrack) => {
      removed.push(removedTrack.id)
    },
  })).toBe(false)

  expect(removed).toEqual([track.id])
})

test('preserves a successfully applied insertion', async () => {
  const track = toLocalTimelineTrack(buildTimelineTrackRow({
    id: 'successful-track',
    index: 0,
    timestamp: 1,
  }))

  let rollbackCalled = false

  expect(await applyCreatedTrackInsertion({
    projectId: 'cloud-project',
    track,
    isCurrentProject: () => true,
    devices: {},
    apply: () => true,
    removeLocalTrack: () => {
      rollbackCalled = true
    },
    removeCloudTrack: async () => {
      rollbackCalled = true
    },
  })).toBe(true)

  expect(rollbackCalled).toBe(false)
})

const synth: TrackInstrumentParams = { kind: 'synth', instanceId: 'instrument:dropped', params: createDefaultSynthParams() }

const createdTrack = async () => {
  const projectId = `project:track-rollback-${crypto.randomUUID()}`
  const repository = createLocalTimelineRepository(projectId)
  const track = toLocalTimelineTrack(await repository.createTrack({ id: 'created-track', kind: 'instrument' }))
  const removed: string[] = []

  const fail = <Result>(whileInserting: () => Promise<Result>, open = true) => applyCreatedTrackInsertion({
    projectId,
    track,
    isCurrentProject: () => open,
    devices: { instrumentInstanceId: synth.instanceId, arpeggiator: true },
    apply: async () => {
      await setLocalEffect(projectId, track.id, 'instrument', synth)
      await setLocalEffect(projectId, track.id, 'arp', { enabled: true })
      await whileInserting()

      return false
    },
    removeLocalTrack: (trackId) => removed.push(trackId),
    removeCloudTrack: async () => { throw new Error('cloud rollback should not run') },
  })

  const stored = async () => ({
    tracks: (await repository.loadSnapshot()).tracks.map((row) => row.id),
    clips: (await repository.loadSnapshot()).clips.map((row) => row.name),
    devices: (await listLocalEffects(projectId)).map((row) => row.effect),
  })

  return { projectId, repository, track, removed, fail, stored }
}

test('a failed insertion takes back the devices it added together with the track', async () => {
  const world = await createdTrack()
  await world.fail(async () => {})

  expect(await world.stored()).toEqual({ tracks: [], clips: [], devices: [] })
  expect(world.removed).toEqual([world.track.id])
})

test('a failed insertion keeps the track and the clip the user put on it, without its own devices', async () => {
  const world = await createdTrack()
  await world.fail(() => world.repository.createClip({ trackId: world.track.id, name: 'Mine', startSec: 0, duration: 1 }))

  expect(await world.stored()).toEqual({ tracks: [world.track.id], clips: ['Mine'], devices: [] })
  expect(world.removed).toEqual([])
})

test('a failed insertion keeps an effect the user added', async () => {
  const world = await createdTrack()
  await world.fail(() => setLocalEffectInstance(world.projectId, world.track.id, 'gate', AUDIO_EFFECT_CONTRACTS.gate.createDefaultParams(), { instanceId: 'gate-1' }))

  expect(await world.stored()).toEqual({ tracks: [world.track.id], clips: [], devices: ['gate'] })
})

test('a failed insertion keeps the instrument the user chose instead', async () => {
  const world = await createdTrack()
  await world.fail(() => setLocalEffect(world.projectId, world.track.id, 'instrument', { ...synth, instanceId: 'instrument:chosen' }))

  expect(await world.stored()).toEqual({ tracks: [world.track.id], clips: [], devices: ['instrument'] })
})

test('a failed insertion leaves the visible project alone when another one is open', async () => {
  const world = await createdTrack()
  await world.fail(async () => {}, false)

  expect((await world.stored()).tracks).toEqual([])
  expect(world.removed).toEqual([])
})
