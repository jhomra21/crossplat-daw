import { installPortableExportBrowserEnvironment } from '~/test-support/portable-export-browser-environment'
// An edit that saves before it leaves its undo step must hold Undo back until it has. Each test presses Undo while the
// edit is still saving: Undo has to take back that edit, not the step before it.
import 'fake-indexeddb/auto'
import { afterEach, expect, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'
import { automationTargetKey, type AutomationEnvelope } from '@daw-browser/shared'
import type { Track } from '@daw-browser/timeline-core/types'
import { createTimelineTrackIndex } from '@daw-browser/timeline-core/track-index'

import { createPersistedEffectState } from '~/components/timeline/create-persisted-effect-state'
import { useMidiEditorPersistence } from '~/hooks/useMidiEditorPersistence'
import { useTimelineActions } from '~/hooks/useTimelineActions'
import { useTimelineHistory } from '~/hooks/useTimelineHistory'
import { useTimelineSelectionState } from '~/hooks/useTimelineSelectionState'
import { convexApi, convexClient } from '~/lib/convex'
import { createPersistedAutomationState } from '~/lib/create-persisted-automation-state'
import { createLocalProject } from '~/lib/local-project-db'
import { createMidiTrackRecordingController } from '~/lib/midi-recording-controller'
import type { MidiAccessContextValue } from '~/lib/midi/midi-access'
import type { MidiInputEvent } from '~/lib/midi/midi-input'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { toLocalTimelineTrack } from '~/lib/timeline-repository/track-row-adapter'
import { createRecordingTargetLock, type RecordingTargetLock } from '~/lib/track-recording-target'
import type { HistoryEntry } from '~/lib/undo/types'
import { unusedHistoryActions } from '~/test-support/unused-history-actions'

const noop = () => undefined

let teardown: Array<() => void> = []

afterEach(() => {
  for (const dispose of teardown.reverse()) dispose()
  teardown = []
})

const setup = async (name: string) => {
  const project = await createLocalProject(`${name} ${crypto.randomUUID()}`)
  const undone: HistoryEntry[] = []
  const replayed: string[] = []

  const history = createRoot((dispose) => {
    teardown.push(dispose)

    return useTimelineHistory({
      projectId: () => project.id,
      userId: () => 'local',
      getTracks: () => [],
      convexClient,
      convexApi,
      grantTrackWrite: noop,
      grantClipWrite: noop,
      persistLocalMix: noop,
      replay: {
        undo: async (entry) => {
          undone.push(entry)
          replayed.push('undo')

          return { applied: true, skipped: [] }
        },
        redo: async () => ({ applied: true, skipped: [] }),
      },
      getActions: () => unusedHistoryActions,
    })
  })

  flush()
  history.pushHistory({ type: 'clip-delete', projectId: project.id, data: { items: [] } })
  flush()

  return { projectId: project.id, repository: createLocalTimelineRepository(project.id), history, undone, replayed }
}

type World = Awaited<ReturnType<typeof setup>>

const undoDuring = async (world: World, edit: Promise<unknown>) => {
  await world.history.handleUndo()
  await edit
}

test('automation commit', async () => {
  const world = await setup('Automation')
  const target: AutomationEnvelope['target'] = { kind: 'master' }
  const targetKey = automationTargetKey(target, 'volume')

  const state = createRoot((dispose) => {
    teardown.push(dispose)

    return createPersistedAutomationState({
      targetKey: () => targetKey,
      envelopes: () => [],
      applyToEngine: noop,
      persistEnvelope: async () => { await world.repository.loadSnapshot() },
      deleteEnvelope: noop,
      trackEdit: world.history.trackEdit,
      onEnvelopeCommitted: () => world.history.pushHistory({
        type: 'automation-envelope-change', projectId: world.projectId, data: { before: null, after: null },
      }),
    })
  })

  await undoDuring(world, state.commitEnvelope({
    id: targetKey, projectId: world.projectId, target, targetKey, parameterId: 'volume', enabled: true, points: [], updatedAt: 1,
  }))
  expect(world.undone.map((entry) => entry.type)).toEqual(['automation-envelope-change'])
})

const trackActions = async (world: World, keepGroup?: { lock: RecordingTargetLock; removal: () => void }) => {
  let tracks: Track[] = (await world.repository.loadSnapshot()).tracks.map(toLocalTimelineTrack)

  return createRoot((dispose) => {
    teardown.push(dispose)
    const selection = useTimelineSelectionState({ projectId: () => world.projectId, tracks: () => tracks })

    return useTimelineActions({
      tracks: () => tracks,
      room: { projectId: () => world.projectId, setProjectId: noop, userId: () => 'local' },
      creation: {
        selection,
        insertLocalTrack: (track, index) => { tracks = tracks.toSpliced(index, 0, track) },
        removeLocalTrack: noop,
        replaceLocalClip: noop,
        updateLocalTrack: noop,
        removeCreatedTrack: async () => {
          keepGroup?.removal()

          return !keepGroup
        },
        grantTrackWrite: noop,
        pushHistory: world.history.pushHistory,
        beginStep: world.history.beginStep,
        trackEdit: world.history.trackEdit,
        applyNewHistoryEntry: world.history.applyNewEntry,
      },
      canWriteTrack: () => true,
      recordingTargetLock: keepGroup?.lock,
      readExternalDevices: async () => new Map(),
      automationEnvelopes: () => [],
      sidechainRoutes: () => [],
      applyAutomationEnvelope: noop,
      navigation: {
        trackLookup: () => createTimelineTrackIndex(tracks),
        selection,
        isPlaying: () => false,
        setPlayhead: noop,
        openClipDetailFor: noop,
        ensureClipBuffer: async () => undefined,
        getScrollElement: () => undefined,
        visibleStartSec: () => 0,
        setVisibleStartSec: noop,
        pixelsPerSecond: () => 100,
      },
    })
  })
}

test('add track', async () => {
  const world = await setup('Add track')
  const actions = await trackActions(world)

  await undoDuring(world, actions.createTimelineTrack())
  expect(world.undone.map((entry) => entry.type)).toEqual(['track-create'])
})

test('reorder tracks', async () => {
  const world = await setup('Reorder')
  const first = await world.repository.createTrack({ index: 0 })
  const second = await world.repository.createTrack({ index: 1 })
  const actions = await trackActions(world)

  await undoDuring(world, actions.reorderTracks([second.id], { trackId: first.id, zone: 'above' }))
  expect(world.undone.map((entry) => entry.type)).toEqual(['track-reorder'])
})

test('a group track kept because of an edit made during its creation has its step below that edit', async () => {
  const world = await setup('Kept group')
  const child = await world.repository.createTrack({ index: 0 })
  const lock = createRecordingTargetLock(() => [toLocalTimelineTrack(child)])

  const actions = await trackActions(world, {
    lock,
    removal: () => { world.history.pushHistory({ type: 'clips-move', projectId: world.projectId, data: { moves: [] } }) },
  })

  const grouped = actions.groupSelectedTracks([child.id])
  lock.start(child.id)
  await grouped
  await world.history.handleUndo()
  await world.history.handleUndo()

  expect(world.undone.map((entry) => entry.type)).toEqual(['clips-move', 'track-create'])
})

test('a group that cannot be saved holds no place in the history', async () => {
  const world = await setup('Unsaved group')
  const child = await world.repository.createTrack({ index: 0 })
  const actions = await trackActions(world)
  await world.repository.deleteTrack(child.id)
  await expect(actions.groupSelectedTracks([child.id])).rejects.toThrow()
  await world.history.handleUndo()
  expect(world.undone.map((entry) => entry.type)).toEqual(['clip-delete'])
})

test('group and ungroup tracks', async () => {
  const world = await setup('Group')
  const child = await world.repository.createTrack({ index: 0 })
  const actions = await trackActions(world)

  await undoDuring(world, actions.groupSelectedTracks([child.id]))
  expect(world.undone.map((entry) => entry.type)).toEqual(['track-group'])

  const grouped = await setup('Ungroup')
  const group = await grouped.repository.createTrack({ index: 0, channelRole: 'group' })
  const ungroupActions = await trackActions(grouped)

  await undoDuring(grouped, ungroupActions.ungroupTrack(group.id))
  expect(grouped.undone.map((entry) => entry.type)).toEqual(['track-ungroup'])
})

test('duplicate track', async () => {
  const world = await setup('Duplicate')
  const source = await world.repository.createTrack({ index: 0 })
  const actions = await trackActions(world)

  await undoDuring(world, actions.duplicateTracks([source.id]))
  expect(world.undone.map((entry) => entry.type)).toEqual(['track-duplicate'])
})

test('effect parameter save', async () => {
  const world = await setup('Effect')

  const state = createRoot((dispose) => {
    teardown.push(dispose)

    return createPersistedEffectState<undefined, number>({
      targetId: () => 'track',
      row: () => undefined,
      readQueryParams: () => undefined,
      createInitialParams: () => 1,
      serializeParams: String,
      createPersistContext: () => ({ projectId: world.projectId }),
      trackEdit: world.history.trackEdit,
      applyToEngine: () => 'applied',
      persistParams: async () => {
        await world.repository.loadSnapshot()

        return { kind: 'committed-unordered' }
      },
      history: () => world.history.pushHistory({ type: 'clips-move', projectId: world.projectId, data: { moves: [] } }),
    })
  })

  state.setForTarget('track', 2)
  await undoDuring(world, state.flushPending())
  expect(world.undone.map((entry) => entry.type)).toEqual(['clips-move'])
})

test('MIDI note edit still waiting to be saved', async () => {
  const world = await setup('Notes')
  const track = await world.repository.createTrack({ index: 0, kind: 'instrument' })
  const clip = await world.repository.createClip({ trackId: track.id, startSec: 0, duration: 4, midi: { wave: 'sine', notes: [] } })
  teardown.push(await installPortableExportBrowserEnvironment())
  // Defined, not assigned: another file in the same run can leave a read-only `window` behind.
  Object.defineProperty(globalThis, 'window', { configurable: true, value: globalThis })
  teardown.push(() => { Reflect.deleteProperty(globalThis, 'window') })

  const persistence = createRoot((dispose) => {
    teardown.push(dispose)

    return useMidiEditorPersistence({
      clipId: () => clip.id,
      projectId: () => world.projectId,
      userId: () => undefined,
      canWrite: () => true,
      trackEdit: world.history.trackEdit,
      onLocalMidiSaved: () => { world.replayed.push('saved') },
    })
  })

  flush()
  persistence.saveSoon({ kind: 'insert', note: { id: 'note', beat: 0, length: 1, pitch: 60, velocity: 1, channel: 1 } })
  world.history.pushHistory({ type: 'clips-move', projectId: world.projectId, data: { moves: [] } })
  await world.history.handleUndo()
  expect(world.replayed).toEqual(['saved', 'undo'])
})

test('MIDI take that ends by itself', async () => {
  const world = await setup('Take')
  const track = toLocalTimelineTrack(await world.repository.createTrack({ index: 0, kind: 'instrument' }))
  let send: (event: MidiInputEvent) => void = noop
  let resetSource: Parameters<MidiAccessContextValue['subscribeSourceReset']>[0] = noop
  const tracked: Array<Promise<unknown>> = []

  const controller = createRoot((dispose) => {
    teardown.push(dispose)

    return createMidiTrackRecordingController({
      audioEngine: { midiEventTimes: () => undefined },
      tracks: () => [track],
      projectId: () => world.projectId,
      userId: () => 'local',
      playheadSec: () => 0,
      bpm: () => 120,
      loopEnabled: () => false,
      recordArmTrackId: () => track.id,
      setTrackLock: noop,
      clearTrackLock: noop,
      createTrackForRecording: async () => null,
      convexClient,
      convexApi,
      removeLocalTrack: noop,
      clearRecordArmForTrack: noop,
      insertLocalClip: noop,
      removeLocalClips: noop,
      selection: { selectPrimaryClip: noop },
      requestTransportPlay: async () => undefined,
      pauseTransport: noop,
      notify: noop,
      historyPush: world.history.pushHistory,
      trackEdit: (edit) => {
        tracked.push(edit)

        return world.history.trackEdit(edit)
      },
      setActiveRecordingTarget: noop,
      setProvisionalClipId: noop,
      isRecording: () => false,
      setIsRecording: noop,
      recordingTrackId: () => null,
      setRecordingTrackId: noop,
    }, {
      status: () => 'ready',
      inputs: () => [],
      requestAccess: async () => undefined,
      setInputSelected: noop,
      subscribe: (subscriber) => {
        send = subscriber

        return noop
      },
      subscribeSourceReset: (subscriber) => {
        resetSource = subscriber

        return noop
      },
      panic: noop,
    })
  })

  expect(await controller.startRecording()).toBe(true)
  send({ sourceId: 'keyboard', timeStamp: 0, channel: 1, kind: 'note-on', note: 60, velocity: 0.5 })
  // Unplugging the last input ends the take without anyone pressing Stop.
  resetSource({ sourceId: 'keyboard', kind: 'source-reset' })
  await Promise.resolve()
  expect(tracked).toHaveLength(1)
  await undoDuring(world, Promise.all(tracked))
  expect(world.undone.map((entry) => entry.type)).toEqual(['clip-create'])
})

// The timeline stays mounted when another project opens, so one history serves both.
test('a save still pending in another project does not hold Undo', async () => {
  const stuck = await createLocalProject(`Stuck ${crypto.randomUUID()}`)
  const open = await createLocalProject(`Open ${crypto.randomUUID()}`)
  const [projectId, setProjectId] = createSignal(stuck.id)
  const undone: string[] = []

  const history = createRoot((dispose) => {
    teardown.push(dispose)

    return useTimelineHistory({
      projectId,
      userId: () => 'local',
      getTracks: () => [],
      convexClient,
      convexApi,
      grantTrackWrite: noop,
      grantClipWrite: noop,
      persistLocalMix: noop,
      replay: {
        undo: async (entry) => {
          undone.push(entry.projectId)

          return { applied: true, skipped: [] }
        },
        redo: async () => ({ applied: true, skipped: [] }),
      },
      getActions: () => unusedHistoryActions,
    })
  })

  flush()
  let finish = () => {}
  const pending = history.trackEdit(new Promise<void>((resolve) => { finish = resolve }))

  setProjectId(open.id)
  flush()
  expect(history.canUndo()).toBe(false)
  history.pushHistory({ type: 'clip-delete', projectId: open.id, data: { items: [] } })
  const undo = history.handleUndo()
  const first = await Promise.race([undo.then(() => 'undone'), new Promise((resolve) => { setTimeout(() => resolve('held'), 500) })])

  expect(first).toBe('undone')
  expect(undone).toEqual([open.id])

  // Back in the first project, its own save still holds Undo.
  setProjectId(stuck.id)
  flush()
  expect(history.canUndo()).toBe(true)
  finish()
  await pending
  await undo
})

// A save the test finishes by hand. Its step reaches history when it finishes, as a real edit's does.
const heldEdit = (world: World, entry: HistoryEntry) => {
  let finish = () => {}
  const saved = new Promise<void>((resolve) => { finish = resolve }).then(() => world.history.pushHistory(entry))
  void world.history.trackEdit(saved)

  return { finish, saved }
}

const settleAll = () => new Promise<void>((resolve) => { setTimeout(resolve, 0) })

for (const first of ['A', 'B']) {
  test(`Undo takes back the edit pending when it was pressed, not one started later (${first} finishes first)`, async () => {
    const world = await setup(`Later ${first}`)
    const a = heldEdit(world, { type: 'clips-move', projectId: world.projectId, data: { moves: [] } })
    const undo = world.history.handleUndo()
    const b = heldEdit(world, { type: 'automation-envelope-change', projectId: world.projectId, data: { before: null, after: null } })
    const [early, late] = first === 'A' ? [a, b] : [b, a]

    early.finish()
    await settleAll()
    late.finish()
    await Promise.all([undo, a.saved, b.saved])

    expect(world.undone.map((entry) => entry.type)).toEqual(['clips-move'])
    await world.history.handleUndo()
    expect(world.undone.map((entry) => entry.type)).toEqual(['clips-move', 'automation-envelope-change'])
  })
}

test('Undo waits for a save that a pending edit starts and awaits', async () => {
  const world = await setup('Follow-up')
  let finish = () => {}
  let finishFollowUp = () => {}

  const followUp = () => world.history.trackEdit(new Promise<void>((resolve) => { finishFollowUp = resolve }).then(() => {
    world.history.pushHistory({ type: 'clips-move', projectId: world.projectId, data: { moves: [] } })
  }))

  void world.history.trackEdit(new Promise<void>((resolve) => { finish = resolve }).then(followUp))
  const undo = world.history.handleUndo()
  finish()
  await settleAll()
  finishFollowUp()
  await undo
  expect(world.undone.map((entry) => entry.type)).toEqual(['clips-move'])
})
