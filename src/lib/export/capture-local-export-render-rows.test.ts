// A capture reads the stored rows every time and reuses what it made of them while they are the same. Ways that can go wrong:
// a stored change in one field is missed (an effect's params, an automation point, a deletion, the tempo), one project's rows
// answer for another, a lane keeps values migrated with params its effect no longer has, and a render changes the shared rows.
import 'fake-indexeddb/auto'
import { expect, test } from 'bun:test'
import type { AutomationEnvelope } from '@daw-browser/shared'

import { captureLocalExportRenderRowsSnapshot } from './capture-local-export-render-rows'
import { createExportRenderStateSnapshot } from './export-render-state'
import { createLocalProject, createLocalProjectEntityRow, openLocalProjectDb } from '~/lib/local-project-db'
import { listLocalEffects } from '~/lib/local-effects'
import { AUTOMATION_ROW_KIND, EFFECT_ROW_KIND } from '~/lib/local-project-rows'

const lane = (projectId: string, value: number) => createLocalProjectEntityRow(AUTOMATION_ROW_KIND, 'lane', {
  id: 'lane', projectId, target: { kind: 'track', trackId: 'track' }, targetKey: 'track:track:volume', parameterId: 'volume', enabled: true,
  points: [{ id: 'point', timeSec: 1, value, interpolation: 'linear' }], updatedAt: 1,
}, 1)

const synth = (gain: number) => createLocalProjectEntityRow(EFFECT_ROW_KIND, 'track:synth', {
  id: 'track:synth', targetId: 'track', effect: 'synth', params: { gain }, updatedAt: 1,
}, 1)

// Written straight to storage and with an unchanged `updatedAt`: nothing but the content says that a row changed.
const seed = async () => {
  const { id } = await createLocalProject('Capture')
  const db = await openLocalProjectDb(id)
  await db.put('entities', lane(id, 0.5))
  await db.put('entities', synth(0.5))

  return { id, db }
}

test('unchanged rows give the same objects, and every stored change is seen', async () => {
  const { id, db } = await seed()
  const first = await captureLocalExportRenderRowsSnapshot(id)
  expect(first.automationEnvelopes[0]?.points[0]?.value).toBe(0.5)
  const again = await captureLocalExportRenderRowsSnapshot(id)
  expect(again.automationEnvelopes[0]).toBe(first.automationEnvelopes[0])
  expect(again.effects[0]).toBe(first.effects[0])

  await db.put('entities', lane(id, 0.25))
  expect((await captureLocalExportRenderRowsSnapshot(id)).automationEnvelopes[0]?.points[0]?.value).toBe(0.25)
  await db.put('entities', synth(0.75))
  expect((await captureLocalExportRenderRowsSnapshot(id)).effects[0]?.params).toMatchObject({ gain: 0.75 })
  expect((await listLocalEffects(id))[0]?.params).toMatchObject({ gain: 0.75 })
  await db.put('projectState', { key: 'bpm', value: 90, updatedAt: 1 })
  expect((await captureLocalExportRenderRowsSnapshot(id)).bpm).toBe(90)
  await db.delete('entities', [AUTOMATION_ROW_KIND, 'lane'])
  expect((await captureLocalExportRenderRowsSnapshot(id)).automationEnvelopes).toEqual([])
})

test('one project does not answer for another', async () => {
  const [first, second] = [await seed(), await seed()]
  await second.db.put('entities', lane(second.id, 0.1))
  const read = async (id: string) => (await captureLocalExportRenderRowsSnapshot(id)).automationEnvelopes.map(({ projectId, points }) => [projectId, points[0]?.value])
  expect([await read(first.id), await read(second.id), await read(first.id)]).toEqual([[[first.id, 0.5]], [[second.id, 0.1]], [[first.id, 0.5]]])
})

test('a render state with an automation edit in flight leaves the shared rows as stored', async () => {
  const { id } = await seed()
  const [stored] = (await captureLocalExportRenderRowsSnapshot(id)).automationEnvelopes

  if (!stored) throw new Error('The lane was not captured.')

  const state = { projectId: id, userId: 'local', masterVolume: 1, cloudRows: undefined }
  const edited = { ...stored, points: stored.points.map((point) => ({ ...point, value: 0.9 })) }
  const patched = await createExportRenderStateSnapshot({ ...state, automationPatches: [{ targetKey: stored.targetKey, envelope: edited }] })
  expect(patched.automationEnvelopes[0]?.points[0]?.value).toBe(0.9)
  expect((await createExportRenderStateSnapshot(state)).automationEnvelopes[0]?.points[0]?.value).toBe(0.5)
})

test('an edit in flight is copied: it can come from a store that changes in place', async () => {
  const points: AutomationEnvelope['points'] = [{ id: 'point', timeSec: 1, value: 0.5, interpolation: 'linear' }]
  const lane: AutomationEnvelope = { id: 'lane', projectId: 'cloud-capture', target: { kind: 'track', trackId: 'track' }, targetKey: 'lane', parameterId: 'volume', enabled: true, points, updatedAt: 1 }

  const state = await createExportRenderStateSnapshot({ projectId: 'cloud-capture', userId: 'user', masterVolume: 1, cloudRows: { effects: [], automationEnvelopes: [] },
    automationPatches: [{ targetKey: 'lane', envelope: lane }] })

  points[0] = { id: 'point', timeSec: 1, value: 0.9, interpolation: 'linear' }
  expect(state.automationEnvelopes[0]?.points[0]?.value).toBe(0.5)
})
