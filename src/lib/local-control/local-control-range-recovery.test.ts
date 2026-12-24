import 'fake-indexeddb/auto'
import { expect, test } from 'bun:test'
import {
  hashRecoveryPayloadSyncV1,
  type ProjectSnapshotV2,
} from '@daw-browser/control'
import type { AutomationPoint, JsonValue } from '@daw-browser/shared'
import { setLocalAutomationEnvelope } from '~/lib/local-automation'
import { createLocalProject, openLocalProjectDb } from '~/lib/local-project-db'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { createLocalControlService } from './local-control-service'

const service = createLocalControlService({ actor: { subject: 'range-recovery', tokenIdentifier: 'range-recovery' } })

// One point every 0.1s, so [20, 22] holds 21 points whatever the envelope's length.
const lane = (prefix: string, count: number, low: number, high: number): AutomationPoint[] => (
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    timeSec: index / 10,
    value: index % 2 === 0 ? low : high,
    interpolation: index % 3 === 0 ? 'hold' : 'linear',
  }))
)

const setup = async (count: number) => {
  const project = await createLocalProject(`Range recovery ${crypto.randomUUID()}`)
  const repository = createLocalTimelineRepository(project.id)
  await repository.createTrack({ id: 'track', kind: 'instrument' })

  // Around [20, 22]: one clip to split, one to trim on each side and one to delete.
  for (const [id, startSec, duration] of [['split', 18, 8], ['left', 19, 2], ['inside', 20.5, 1], ['right', 21, 3]] as const) {
    await repository.createClip({ id, trackId: 'track', startSec, duration, midi: { wave: 'sine', notes: [] } })
  }

  const envelope = (parameterId: string, points: AutomationPoint[]) => setLocalAutomationEnvelope(project.id, {
    id: `track:track:${parameterId}`, projectId: project.id, targetKey: `track:track:${parameterId}`,
    target: { kind: 'track', trackId: 'track' }, parameterId, enabled: true, points, updatedAt: 1,
  })

  await envelope('volume', lane('volume', count, 0.25, 0.75))
  await envelope('pan', lane('pan', count, -0.5, 0.5))

  return project.id
}

const read = (projectId: string) => service.snapshotV2({ projectId })

// Ids are left out: a clip the edit created is new material, not part of what undo has to match.
const material = (snapshot: ProjectSnapshotV2) => ({
  clips: snapshot.clips.map(({ id: _id, ...clip }) => clip)
    .sort((left, right) => left.startSec - right.startSec || left.duration - right.duration),
  automation: snapshot.automation,
})

const commit = async (projectId: string, action: JsonValue) => {
  const request = {
    version: 'v1', projectId, actions: [action], expectedRevision: (await read(projectId)).project.revision,
  }

  const preview = await service.preview(request)
  const approval = preview.approval?.required ? await service.requestApproval(request) : undefined

  return service.commit({ ...request, idempotencyKey: crypto.randomUUID(), ...approval && { approvalToken: approval.approvalToken } })
}

const restore = (projectId: string, id: string) => commit(projectId, { kind: 'recovery.restore', recovery: { id } })

const recoveryRow = async (projectId: string, id: string) => {
  const row = await (await openLocalProjectDb(projectId)).get('controlRecoveries', id)

  if (!row) throw new Error('Expected a recovery row.')

  return row
}

const track = { source: 'persisted', id: 'track' } as const
const rangeDelete = { kind: 'timeline.range.delete', tracks: [track], startSec: 20, endSec: 22 }

// The destination holds other points, so the move removes there and at the source.
const rangeMove = { kind: 'timeline.range.move', tracks: [track], startSec: 20, endSec: 22, toStartSec: 40.05 }

for (const count of [1_001, 10_000]) {
  for (const action of [rangeDelete, rangeMove]) {
    test(`${action.kind} over ${count}-point envelopes undoes and redoes exactly`, async () => {
      const projectId = await setup(count)
      const before = await read(projectId)

      const edited = await commit(projectId, action)
      const after = await read(projectId)
      expect(after.automation).not.toEqual(before.automation)
      const recoveryId = edited.recoveries[0]!.id
      // Two envelopes, about twenty points removed from each end of the edit.
      expect((await recoveryRow(projectId, recoveryId)).payload.length).toBeLessThan(16_000)

      await restore(projectId, recoveryId)
      expect(material(await read(projectId))).toEqual(material(before))

      const redone = await commit(projectId, action)
      expect((await read(projectId)).automation).toEqual(after.automation)

      await restore(projectId, redone.recoveries[0]!.id)
      expect(material(await read(projectId))).toEqual(material(before))
    }, 60_000)
  }
}

test('undo refuses to overwrite an envelope changed after the edit', async () => {
  const projectId = await setup(1_001)
  const edited = await commit(projectId, rangeDelete)
  const volume = (await read(projectId)).automation.find((entry) => entry.parameterId === 'volume')!

  // Far outside the edited range.
  await setLocalAutomationEnvelope(projectId, {
    id: 'track:track:volume', projectId, targetKey: 'track:track:volume', target: { kind: 'track', trackId: 'track' },
    parameterId: 'volume', enabled: true, updatedAt: 2,
    points: volume.points.map((point) => point.id === 'volume-900' ? { ...point, value: 0.1 } : point),
  })
  const changed = await read(projectId)

  await expect(restore(projectId, edited.recoveries[0]!.id)).rejects.toThrow(/drifted/i)
  expect(await read(projectId)).toEqual(changed)
})

test('an edit that removes more points than a recovery holds is refused without writes', async () => {
  const projectId = await setup(1_200)
  const before = await read(projectId)

  await expect(commit(projectId, { kind: 'timeline.range.delete', tracks: [track], startSec: 0, endSec: 119 }))
    .rejects.toThrow('Recovery payload cannot be captured.')
  expect(await read(projectId)).toEqual(before)
})

// Written by the build that stored whole envelopes (commit fc8302aa5), for the edit this test makes.
const wholeEnvelopePayload = String.raw`{"data":{"automation":[{"before":{"enabled":true,"parameterId":"volume","points":[{"id":"a","interpolation":"hold","timeSec":1,"value":0.25},{"id":"b","interpolation":"linear","timeSec":2,"value":0.5},{"id":"c","interpolation":"hold","timeSec":3,"value":0.75},{"id":"d","interpolation":"linear","timeSec":5,"value":1}],"projectId":"PROJECT","targetKey":"automation:v2:[\"track\",\"track\",null,\"volume\"]","targetKind":"track","trackId":"track","updatedAt":0},"expectedAfterDigest":"bda0935b4c0e53f36913c31d3abaf8116e53e07d221f751ec46b0c77f370de9d","id":"automation:v2:[\"track\",\"track\",null,\"volume\"]"}],"createdClips":[],"deletedClips":[],"range":{"endSec":4,"startSec":2,"trackIds":["track"]},"updatedClips":[]},"kind":"timeline.range.delete","version":2}`

test('a recovery stored with whole envelopes still restores', async () => {
  const project = await createLocalProject(`Stored recovery ${crypto.randomUUID()}`)
  await createLocalTimelineRepository(project.id).createTrack({ id: 'track', kind: 'instrument' })
  await setLocalAutomationEnvelope(project.id, {
    id: 'track:track:volume', projectId: project.id, targetKey: 'track:track:volume', target: { kind: 'track', trackId: 'track' },
    parameterId: 'volume', enabled: true, updatedAt: 1,
    points: [
      { id: 'a', timeSec: 1, value: 0.25, interpolation: 'hold' }, { id: 'b', timeSec: 2, value: 0.5, interpolation: 'linear' },
      { id: 'c', timeSec: 3, value: 0.75, interpolation: 'hold' }, { id: 'd', timeSec: 5, value: 1, interpolation: 'linear' },
    ],
  })
  const before = await read(project.id)
  const edited = await commit(project.id, { kind: 'timeline.range.delete', tracks: [track], startSec: 2, endSec: 4 })
  const row = await recoveryRow(project.id, edited.recoveries[0]!.id)
  const payload = wholeEnvelopePayload.replaceAll('PROJECT', project.id)
  await (await openLocalProjectDb(project.id)).put('controlRecoveries', { ...row, payload, payloadHash: hashRecoveryPayloadSyncV1(payload) })

  await restore(project.id, row.id)
  expect((await read(project.id)).automation).toEqual(before.automation)
})

const rangeDeleteOf = (startSec: number, endSec: number) => ({ kind: 'timeline.range.delete', tracks: [track], startSec, endSec })

test('undo walks back through edits whose clips a later undo restored', async () => {
  const projectId = await setup(10)
  const before = await read(projectId)
  const first = await commit(projectId, rangeDelete)
  const trimmed = await read(projectId)

  // Removes every clip the first edit trimmed or created.
  const second = await commit(projectId, rangeDeleteOf(18, 30))
  await restore(projectId, second.recoveries[0]!.id)
  expect((await read(projectId)).clips).toEqual(trimmed.clips)

  const single = await commit(projectId, { kind: 'clip.delete', clip: { source: 'persisted', id: 'left' } })
  await restore(projectId, single.recoveries[0]!.id)
  expect((await read(projectId)).clips).toEqual(trimmed.clips)

  await restore(projectId, first.recoveries[0]!.id)
  expect((await read(projectId)).clips).toEqual(before.clips)
})

for (const action of [rangeDelete, rangeMove]) {
  test(`redoing ${action.kind} brings back its pieces as the same clips`, async () => {
    const projectId = await setup(10)
    const before = await read(projectId)
    const edited = await commit(projectId, action)
    const after = await read(projectId)

    await restore(projectId, edited.recoveries[0]!.id)
    const redone = await commit(projectId, action)
    expect((await read(projectId)).clips).toEqual(after.clips)

    await restore(projectId, redone.recoveries[0]!.id)
    expect((await read(projectId)).clips).toEqual(before.clips)
  })
}

test('cutting the same material again while the first piece is elsewhere makes a distinct clip', async () => {
  const project = await createLocalProject(`Range pieces ${crypto.randomUUID()}`)
  const repository = createLocalTimelineRepository(project.id)
  await repository.createTrack({ id: 'track', kind: 'instrument' })
  const whole = { trackId: 'track', startSec: 0, duration: 8, name: 'Whole', midi: { wave: 'sine' as const, notes: [] } }
  const first = await repository.createClip(whole)
  await commit(project.id, rangeDeleteOf(2, 4))
  await commit(project.id, { kind: 'timeline.range.move', tracks: [track], startSec: 4, endSec: 8, toStartSec: 20 })
  await repository.deleteClips([first.id])
  await repository.createClip(whole)
  await commit(project.id, rangeDeleteOf(2, 4))

  const { clips } = await read(project.id)
  expect(clips).toHaveLength(3)
  expect(new Set(clips.map((clip) => clip.id)).size).toBe(3)
})
