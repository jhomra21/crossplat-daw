// A save can finish after another project opened. Its undo step belongs to the project it changed, and nothing of the
// project on screen may leak into it.
//
// How it could fail, and the test that catches each
// - the step is dropped, or lands in the project on screen                     -> goes to the history of its own project
// - the other project's Undo button lights up                                  -> goes to the history of its own project
// - a cloud step is stamped with the other project's tempo                     -> is not stamped with the tempo of the project on screen
// - a step begun before the switch lands in the other project, or its tempo      -> begun before a switch
// - a step that saves after the timeline is gone is lost                       -> finishes after the timeline is gone
// - a step that saves after the project was opened again replaces the steps made since -> opened again
// - a writer names the project or reads the tracks only after its save         -> automation, range drop, device delete, send, preset
import 'fake-indexeddb/auto'
import { afterEach, expect, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'
import { automationTargetKey, type AutomationEnvelope } from '@daw-browser/shared'
import { AudioEngine } from '@daw-browser/audio-engine/audio-engine'
import type { Track } from '@daw-browser/timeline-core/types'

import createTimelineDeviceDelete from '~/components/timeline/create-timeline-device-delete'
import { createTimelineRangeEdit } from '~/hooks/create-timeline-range-edit'
import { useTimelineAutomationController } from '~/hooks/useTimelineAutomationController'
import { useTimelineHistory } from '~/hooks/useTimelineHistory'
import { useTimelineMixerController } from '~/hooks/useTimelineMixerController'
import { useTimelineSelectionState } from '~/hooks/useTimelineSelectionState'
import { convexApi, convexClient } from '~/lib/convex'
import { loadLocalHistory } from '~/lib/local-history'
import { createLocalProject } from '~/lib/local-project-db'
import { flushLocalProjectPendingWrites } from '~/lib/local-project-pending-writes'
import { loadHistory } from '~/lib/timeline-storage'
import { installHermeticWindow } from '~/lib/test/hermetic-browser-environment'
import { createProjectControlClient } from '~/lib/project-control-client'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import type { HistoryEntry } from '~/lib/undo/types'
import { unusedHistoryActions } from '~/test-support/unused-history-actions'

const noop = () => undefined
let teardown: Array<() => void> = []

afterEach(() => {

  for (const dispose of teardown.reverse()) dispose()

  teardown = []
})

const historyAt = (first: string, bpm = () => 120) => {
  const [projectId, setProjectId] = createSignal(first)
  const undone: HistoryEntry[] = []

  const history = createRoot((dispose) => {
    teardown.push(dispose)

    return useTimelineHistory({
      projectId,
      userId: () => 'user-1',
      bpm,
      getTracks: () => [],
      convexClient,
      convexApi,
      grantTrackWrite: noop,
      grantClipWrite: noop,
      persistLocalMix: noop,
      replay: {
        undo: async (entry) => {
          undone.push(entry)

          return { applied: true, skipped: [] }
        },
        redo: async () => ({ applied: true, skipped: [] }),
      },
      getActions: () => unusedHistoryActions,
    })
  })

  const open = (next: string) => {
    setProjectId(next)
    flush()
  }

  const undo = async () => {
    await history.handleUndo()
    flush()
  }

  flush()

  return { projectId, open, undo, undone, history }
}

const step = (projectId: string): HistoryEntry => ({ type: 'clips-move', projectId, data: { moves: [] } })

test('a late step goes to the history of its own project', async () => {
  const [first, second] = [(await createLocalProject('Late first')).id, (await createLocalProject('Late second')).id]
  const world = historyAt(first)
  let finish = () => {}
  const save = new Promise<void>((resolve) => { finish = resolve }).then(() => world.history.pushHistory(step(first)))
  void world.history.trackEdit(save)

  world.open(second)
  finish()
  await save
  flush()

  expect(world.history.canUndo()).toBe(false)
  await world.undo()
  expect(world.undone).toEqual([])

  world.open(first)
  expect(world.history.canUndo()).toBe(true)
  await world.undo()
  expect(world.undone.map((entry) => entry.projectId)).toEqual([first])
})

test('a late cloud step is not stamped with the tempo of the project on screen', async () => {
  const [first, second] = [`cloud-${crypto.randomUUID()}`, `cloud-${crypto.randomUUID()}`]
  const world = historyAt(first, () => 90)
  world.open(second)
  world.history.pushHistory(step(first))
  world.history.pushHistory({ ...step(first), basisTempoBpm: 100 })
  world.open(first)
  await world.undo()
  await world.undo()

  expect(world.undone.map((entry) => entry.basisTempoBpm)).toEqual([100, undefined])
})

test('a step begun before a switch is filled in its own project, below the edits made there meanwhile', async () => {
  const [first, second] = [`cloud-${crypto.randomUUID()}`, `cloud-${crypto.randomUUID()}`]
  const world = historyAt(first, () => 90)
  const begun = [world.history.beginStep(first), world.history.beginStep(first)]
  world.history.pushHistory({ ...step(first), basisTempoBpm: 70 })
  world.open(second)
  world.history.pushHistory({ ...step(second), basisTempoBpm: 60 })
  begun[0]?.commit([step(first)], 100)
  begun[1]?.commit([step(first)])
  await world.undo()
  await world.undo()
  expect(world.undone.map((entry) => [entry.projectId, entry.basisTempoBpm])).toEqual([[second, 60]])

  world.open(first)

  for (let press = 0; press < 4; press += 1) await world.undo()

  expect(world.undone.slice(1).map((entry) => [entry.projectId, entry.basisTempoBpm])).toEqual([[first, 70], [first, undefined], [first, 100]])
})

test('a step of several entries is one section, a section inside it is flattened, and an empty one is no step', async () => {
  const project = (await createLocalProject('Sections')).id
  const world = historyAt(project)
  world.history.beginStep(project).commit([])
  flush()
  expect(world.history.canUndo()).toBe(false)
  world.history.beginStep(project).commit([step(project), { type: 'section-edit', projectId: project, data: { entries: [step(project), step(project)] } }])
  await world.undo()
  await world.undo()

  expect(world.undone.map((entry) => entry.type === 'section-edit' && entry.data.entries.map((child) => child.type))).toEqual([['clips-move', 'clips-move', 'clips-move']])
})

test('a step that finishes after the timeline is gone is stored', async () => {
  const project = (await createLocalProject('Closed')).id
  const world = historyAt(project)
  await loadLocalHistory(project)
  const begun = world.history.beginStep(project)

  for (const dispose of teardown.splice(0)) dispose()

  begun.commit([step(project)])
  await flushLocalProjectPendingWrites(project)

  expect((await loadLocalHistory(project))?.undo).toEqual([step(project)])
})

test('a project closed with a step still saving has nothing of it stored, and reopens with the finished steps', async () => {
  const project = (await createLocalProject('Unfinished')).id
  const world = historyAt(project)
  await loadLocalHistory(project)
  world.history.pushHistory(step(project))
  world.history.beginStep(project)
  world.history.pushHistory({ type: 'clip-delete', projectId: project, data: { items: [] } })
  await flushLocalProjectPendingWrites(project)

  for (const dispose of teardown.splice(0)) dispose()

  expect((await loadLocalHistory(project))?.undo.map((entry) => entry.type)).toEqual(['clips-move', 'clip-delete'])

  const reopened = historyAt(project)
  await loadLocalHistory(project)

  for (let press = 0; press < 3; press += 1) await reopened.undo()

  expect(reopened.undone.map((entry) => entry.type)).toEqual(['clip-delete', 'clips-move'])
})

for (const kind of ['local', 'cloud'] as const) {
  test(`a step that finishes after the ${kind} project was opened again leaves the steps made since`, async () => {
    const values = new Map<string, string>()

    teardown.push(installHermeticWindow({
      localStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) } },
    }))

    const project = kind === 'local' ? (await createLocalProject('Opened again')).id : `cloud-${crypto.randomUUID()}`
    const closed = historyAt(project)
    const close = teardown.pop()
    await loadLocalHistory(project)
    closed.history.pushHistory(step(project))
    const begun = closed.history.beginStep(project)
    await flushLocalProjectPendingWrites(project)
    close?.()

    const stored = async () => (kind === 'local' ? await loadLocalHistory(project) : loadHistory({ projectId: project, userId: 'user-1' }))?.undo.map((entry) => entry.type)
    const reopened = historyAt(project)
    await loadLocalHistory(project)
    reopened.history.pushHistory({ type: 'clip-delete', projectId: project, data: { items: [] } })
    await flushLocalProjectPendingWrites(project)
    expect(await stored()).toEqual(['clips-move', 'clip-delete'])

    begun.commit([step(project)])
    await loadLocalHistory(project)
    expect(await stored()).toEqual(['clips-move', 'clip-delete'])
    closed.history.pushHistory(step(project))
    await loadLocalHistory(project)
    expect(await stored()).toEqual(['clips-move', 'clip-delete'])
  })
}

test('automation saved after a switch names the project it was saved in', async () => {
  const previousLocalStorage = globalThis.localStorage
  Reflect.set(globalThis, 'localStorage', { getItem: () => null, setItem: noop })
  teardown.push(() => { Reflect.set(globalThis, 'localStorage', previousLocalStorage) })
  const [first, second] = [(await createLocalProject('Automation first')).id, (await createLocalProject('Automation second')).id]
  const pushed: HistoryEntry[] = []
  const [projectId, setProjectId] = createSignal(first)
  let finish = () => {}
  const saved = new Promise<void>((resolve) => { finish = resolve })

  const controller = createRoot((dispose) => {
    teardown.push(dispose)

    return useTimelineAutomationController({
      projectId,
      userId: () => 'local',
      tracks: () => [],
      masterVolume: () => 1,
      masterReady: () => false,
      remoteRows: () => [],
      remoteEffects: () => undefined,
      audioEngine: new AudioEngine(),
      isPlaying: () => false,
      playheadSec: () => 0,
      selectedTrackId: () => '',
      pushHistory: (entry) => { pushed.push(entry) },
      trackEdit: (edit) => {
        void edit.then(finish, finish)

        return edit
      },
    })
  })

  flush()
  const target: AutomationEnvelope['target'] = { kind: 'master' }
  const targetKey = automationTargetKey(target, 'volume')

  controller.workspace().envelopes.commit({ id: targetKey, projectId: first, target, targetKey, parameterId: 'volume', enabled: true, points: [], updatedAt: 1 })
  setProjectId(second)
  flush()
  await saved

  expect(pushed.map((entry) => entry.projectId)).toEqual([first])
})

test('a drop that replaced clips keeps its step in the project it cut', async () => {
  const [first, second] = [`local-first-${crypto.randomUUID()}`, `local-second-${crypto.randomUUID()}`]
  const pushed: HistoryEntry[] = []

  const rangeEdit = createRoot((dispose) => {
    teardown.push(dispose)

    return createTimelineRangeEdit({
      project: { id: () => second, userId: () => 'local' },
      timeline: {
        tracks: () => [],
        displayTrackIds: () => [],
        canWriteTrack: () => true,
        bpm: () => 120,
        playheadSec: () => 0,
        automationEnvelopes: () => [],
        selection: useTimelineSelectionState({ projectId: () => second, tracks: () => [] }),
      },
      clips: { insertLocalClip: noop, removeLocalClips: noop, audioBufferCache: { storeBuffer: noop, storeBuffers: noop, removeBuffer: noop } },
      control: { convexClient, convexApi },
      getWritableSelectedClipIds: (ids) => ids,
      applyAutomationEnvelope: noop,
      historyPush: (entry) => { pushed.push(entry) },
      trackEdit: (edit) => edit,
      refuseFrozenEdit: () => () => undefined,
      notify: noop,
      refreshLocalTimeline: async () => {},
      deleteSelectedClips: async () => {},
      duplicateSelectedClips: async () => {},
      requestDeleteTrack: noop,
    })
  })

  await rangeEdit.dropClearing.finish({
    entries: [{ type: 'control-range-delete', projectId: first, data: { recoveryId: 'recovery', trackRefs: [], startSec: 0, endSec: 1 } }],
    restore: async () => {},
  }, [step(first)], 120)

  expect(pushed.map((entry) => entry.projectId)).toEqual([first])
})

test('a device delete that saves after a switch still names its track', async () => {
  const project = await createLocalProject(`Device late ${crypto.randomUUID()}`)
  const repository = createLocalTimelineRepository(project.id)
  const row = await repository.createTrack({ index: 0, kind: 'audio' })
  const control = createProjectControlClient({ projectId: project.id, convexClient, convexApi })

  await control.commitV1({
    version: 'v1', projectId: project.id, expectedRevision: (await control.snapshotV2()).project.revision, idempotencyKey: crypto.randomUUID(),
    actions: [{ kind: 'effect.upsert', clientRef: 'gate', target: { kind: 'track', track: { source: 'persisted', id: row.id } }, effectKind: 'gate' }],
  })

  const instanceId = (await control.snapshotV2()).processors.find((processor) => processor.processor.kind === 'gate')?.instanceId

  if (!instanceId) throw new Error('Expected the effect.')
  const pushed: HistoryEntry[] = []
  let tracks: Track[] = [{ id: row.id, historyRef: 'history-ref', name: 'A', volume: 1, clips: [], channelRole: 'track' }]

  const remove = createTimelineDeviceDelete({
    projectId: () => project.id,
    userId: () => 'local',
    tracks: () => tracks,
    convexClient,
    convexApi,
    pushHistory: (entry) => { pushed.push(entry) },
    trackEdit: (edit) => edit,
    notify: noop,
  })

  const removed = remove(row.id, { kind: 'effect', effectKind: 'gate', instanceId })
  tracks = []
  expect(await removed).toBe(true)
  expect(pushed.map((entry) => entry.type === 'device-delete' && entry.data.trackRef)).toEqual(['history-ref'])
})

test('a send that saves after a switch still names its return track', async () => {
  teardown.push(installHermeticWindow({ clearTimeout, setTimeout }))
  const project = await createLocalProject(`Send late ${crypto.randomUUID()}`)
  const repository = createLocalTimelineRepository(project.id)

  const tracks: Track[] = [
    { id: 'track:source', historyRef: 'source-ref', name: 'Source', volume: 0.8, clips: [], channelRole: 'track', sends: [] },
    { id: 'track:return', historyRef: 'return-ref', name: 'A', volume: 0.8, clips: [], channelRole: 'return' },
  ]

  for (const [index, track] of tracks.entries()) await repository.createTrack({ id: track.id, index, channelRole: track.channelRole })
  const [projectId, setProjectId] = createSignal(project.id)
  const pushed: HistoryEntry[] = []
  let arrived = () => {}
  const entry = new Promise<void>((resolve) => { arrived = resolve })

  const controller = createRoot((dispose) => {
    teardown.push(dispose)

    return useTimelineMixerController({
      projectId,
      userId: () => '',
      syncMix: () => false,
      tracks: () => projectId() === project.id ? tracks : [],
      localMix: { byTrackId: () => ({}), apply: noop, persist: noop },
      optimisticTrackIds: () => new Set<string>(),
      canWriteTrack: () => true,
      pushHistory: (value) => {
        pushed.push(value)
        arrived()
      },
      serverTrackState: () => null,
    })
  })

  flush()
  controller.updateTrackSendAmount('track:source', 'track:return', 0.5)
  setProjectId(`local-elsewhere-${crypto.randomUUID()}`)
  flush()
  await entry

  expect(pushed.map((value) => value.type === 'track-routing' && value.data.to.sends)).toEqual([[{ targetTrackRef: 'return-ref', amount: 0.5 }]])
})
