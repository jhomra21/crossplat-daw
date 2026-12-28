// Drops from the device browser, through the real panel devices, the real history hook and the real local project storage.
//
// How a drop could fail, and the scenario that catches each
// - the clip of an instrument drop has no undo step, or the drop needs several undos -> undo after a drop equals the stored rows before it
// - redo loses the track, its color, the instrument, its params or the clip          -> redo equals the stored rows after the drop
// - another project opens while the instrument saves and the clip lands there        -> the copy is compared before and after
// - a rejected save escapes the drop, or leaves a step for a track that is gone      -> no rejection, one notice, nothing to undo
// - Undo pressed at once takes back the step before the drop                         -> undo without awaiting the drop
// - an edit the user makes elsewhere meanwhile joins the drop's step                 -> it is undone separately
import 'fake-indexeddb/auto'
import { afterEach, expect, test } from 'bun:test'
import { createComponent, createSignal, flush } from 'solid-js'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { AudioEngine } from '@daw-browser/audio-engine/audio-engine'
import { AUDIO_EFFECT_CONTRACTS, createDefaultArpeggiatorParams, createDefaultSamplerParams, createDefaultSynthParams, type TrackInstrumentParams } from '@daw-browser/shared'
import { createTimelineTrackIndex } from '@daw-browser/timeline-core/track-index'
import type { Track } from '@daw-browser/timeline-core/types'

import { createEffectsPanelController } from '~/components/timeline/create-effects-panel-controller'
import { createTimelineDeviceDrop } from '~/components/timeline/create-timeline-device-drop'
import { createTimelineDeviceHistory } from '~/components/timeline/create-timeline-device-history'
import createTimelineEffectCommit from '~/components/timeline/create-timeline-effect-commit'
import { useTimelineActions } from '~/hooks/useTimelineActions'
import { useTimelineHistory } from '~/hooks/useTimelineHistory'
import { useTimelineSelectionState } from '~/hooks/useTimelineSelectionState'
import { pushClipCreateHistory } from '~/lib/clip-create'
import { convexApi, convexClient } from '~/lib/convex'
import { createDrumRackBufferSync } from '~/lib/drum-rack-buffer-sync'
import { listLocalEffects, setLocalEffect } from '~/lib/local-effects'
import { loadLocalHistory } from '~/lib/local-history'
import { createLocalProject } from '~/lib/local-project-db'
import { flushLocalProjectPendingWrites } from '~/lib/local-project-pending-writes'
import { duplicateLocalProject } from '~/lib/project-copy'
import { createSamplerBufferSync } from '~/lib/sampler-buffer-sync'
import type { BrowserDragPayload, BrowserDropTarget } from '~/lib/timeline-browser/browser-drag-types'
import type { TimelineDeviceInsertActions } from '~/lib/timeline-device-insert-actions'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { removeCreatedTrack, type RemoveCreatedTrack } from '~/lib/timeline-track-creation-rollback'
import type { Deps } from '~/lib/undo/exec'
import { getTrackHistoryRef } from '~/lib/undo/refs'
import { expectSteps, storedProject, visibleTracks } from '~/test-support/stored-project'
import { createFlushedRoot, mountElement } from '~/test-support/create-flushed-root'
import { unusedHistoryActions } from '~/test-support/unused-history-actions'

const noop = () => undefined
let teardown: Array<() => void> = []

afterEach(() => {
  for (const dispose of teardown.reverse()) dispose()
  teardown = []
})

const synth = (gain: number): TrackInstrumentParams => ({ kind: 'synth', instanceId: `instrument:${crypto.randomUUID()}`, params: { ...createDefaultSynthParams(), gain } })

type SaveHolds = { instrument: () => Promise<void>; clip?: () => Promise<void> }

const setup = async (instrument?: TrackInstrumentParams) => {
  const project = await createLocalProject(`Drop ${crypto.randomUUID()}`)
  const repository = createLocalTimelineRepository(project.id)
  const keys = await repository.createTrack({ name: 'Keys', kind: 'instrument', color: '#336699' })

  if (instrument) await setLocalEffect(project.id, keys.id, 'instrument', instrument)
  const copy = await duplicateLocalProject(project.id)

  const [projectId, setProjectId] = createSignal(project.id)
  const [generation, setGeneration] = createSignal(1)
  const [tracks, setTracks] = createSignal(await visibleTracks(project.id))
  const notices: string[] = []
  const opened: string[] = []
  const selectedClips: string[] = []
  const engine = new AudioEngine()
  const holds: SaveHolds = { instrument: async () => {} }

  engine.setTrackInstrument = () => 'applied'

  engine.clearTrackInstrument = noop
  engine.setTrackFxInstances = async () => 'applied'
  let actions: TimelineDeviceInsertActions | undefined

  const patchTrack = (trackId: string, patch: (track: Track) => Track) => {
    setTracks((current) => current.map((track) => track.id === trackId ? patch(track) : track))
  }

  const insertLocalTrack = (track: Track, index: number) => { setTracks((current) => current.toSpliced(index, 0, track)) }
  const removeLocalTrack = (trackId: string) => { setTracks((current) => current.filter((track) => track.id !== trackId)) }
  const insertLocalClip = (trackId: string, clip: Track['clips'][number]) => { patchTrack(trackId, (track) => ({ ...track, clips: [...track.clips, clip] })) }

  const rollBackCreatedTrack: RemoveCreatedTrack = (ownerProjectId, track, devices) => removeCreatedTrack({
    convexClient, convexApi, userId: undefined, projectId: ownerProjectId, track, devices,
    removeLocalTrack: (trackId) => { if (projectId() === ownerProjectId) removeLocalTrack(trackId) },
  })

  const historyActions: Deps['actions'] = {
    ...unusedHistoryActions,
    insertLocalTrack,
    removeLocalTrack,
    insertLocalClip,
    removeLocalClips: (ids) => {
      const removed = new Set(ids)
      setTracks((current) => current.map((track) => ({ ...track, clips: track.clips.filter((clip) => !removed.has(clip.id)) })))
    },
    rescheduleChangedClips: noop,
    commitClipMoves: noop,
    applyTrackRouting: noop,
    refreshLocalTimeline: async () => { setTracks(await visibleTracks(projectId())) },
  }

  const world = createFlushedRoot((dispose) => {
    teardown.push(dispose)

    const history = useTimelineHistory({
      projectId,
      userId: () => 'local',
      getTracks: tracks,
      convexClient,
      convexApi,
      grantTrackWrite: noop,
      grantClipWrite: noop,
      persistLocalMix: noop,
      getActions: () => historyActions,
      notify: (title, message) => { notices.push(`${title}: ${message}`) },
    })

    const { pushHistory, trackEdit, beginStep } = history
    const selection = useTimelineSelectionState({ projectId, tracks })

    const timelineActions = useTimelineActions({
      tracks,
      room: { projectId, setProjectId: noop, userId: () => 'local' },
      creation: {
        selection, insertLocalTrack, removeLocalTrack, replaceLocalClip: noop, updateLocalTrack: noop,
        removeCreatedTrack: rollBackCreatedTrack, grantTrackWrite: noop, pushHistory, beginStep, trackEdit, applyNewHistoryEntry: history.applyNewEntry,
      },
      canWriteTrack: () => true,
      readExternalDevices: async () => new Map(),
      automationEnvelopes: () => [],
      sidechainRoutes: () => [],
      applyAutomationEnvelope: noop,
      navigation: {
        trackLookup: () => createTimelineTrackIndex(tracks()),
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

    const deviceHistory = createTimelineDeviceHistory({ projectId, tracks, pushHistory, trackEdit, notify: noop })
    const samplerBufferSync = createSamplerBufferSync()

    // A sampler is saved once the engine has taken it, so holding that holds the save.
    samplerBufferSync.syncTrack = async () => {
      await holds.instrument()

      return 'applied'
    }

    const drumRackBufferSync = createDrumRackBufferSync()
    teardown.push(samplerBufferSync.dispose, drumRackBufferSync.dispose)

    const mount = () => mountElement(() => createComponent(QueryClientProvider, {
      client: new QueryClient(),
      get children() {
        createEffectsPanelController({
          isOpen: () => true,
          selectedFXTarget: () => 'master',
          tracks,
          sidechainRoutes: () => [],
          audioEngine: () => engine,
          projectId,
          userId: () => undefined,
          playheadSec: () => 0,
          onClose: noop,
          onSelectClip: (_trackId, clipId) => { selectedClips.push(clipId) },
          insertLocalClip,
          onClipCreated: (created) => pushClipCreateHistory({ historyPush: pushHistory, ...created }),
          onEffectParamsCommitted: createTimelineEffectCommit({ projectId, tracks, pushHistory }).committed,
          usesLegacyAudioEngine: () => true,
          projectGeneration: generation,
          onLocalSaveFailed: (_projectId, message) => { notices.push(message) },
          onEffectError: (title, message) => { notices.push(`${title}: ${message}`) },
          onDevicesInserted: deviceHistory.inserted,
          trackEdit,
          onDeviceInsertActionsChange: (next) => {
            actions = {
              ...next,
              addMidiClipToTarget: (...args) => (
                holds.clip ? holds.clip().then(() => next.addMidiClipToTarget(...args)) : next.addMidiClipToTarget(...args)
              ),
            }
          },
          samplerBufferSync,
          drumRackBufferSync,
        })

        return null
      },
    }))

    const createDrop = () => createTimelineDeviceDrop({
      projectId,
      mountedProjectGeneration: generation,
      tracks,
      deviceInsertActions: () => actions,
      createTimelineTrack: timelineActions.createTimelineTrack,
      removeCreatedTrack: rollBackCreatedTrack,
      openEffectsForTarget: (targetId) => { opened.push(targetId) },
      beginStep,
      trackEdit,
      notify: (title, message) => { notices.push(`${title}: ${message}`) },
    })

    return { history, mount, createDrop, timelineActions }
  })

  createFlushedRoot((dispose) => {
    teardown.push(dispose)

    return world.mount()
  })
  const drop = world.createDrop()

  if (!actions) throw new Error('Expected the insert actions.')
  const insertActions = actions
  // The stored instruments have reached the panel.
  await listLocalEffects(project.id)
  await new Promise<void>((resolve) => { queueMicrotask(resolve) })
  flush()

  const undo = async () => {
    await world.history.handleUndo()
    flush()
  }

  const redo = async () => {
    await world.history.handleRedo()
    flush()
  }

  return {
    ...world, project, copy, keys, repository, tracks, notices, opened, selectedClips, holds, insertActions, drop, undo, redo,
    stored: () => storedProject(project.id),
    showStored: (shown: Track[]) => {
      setTracks(shown)
      flush()
    },
    open: (id: string, shown: Track[]) => {
      setProjectId(id)
      setGeneration((current) => current + 1)
      setTracks(shown)
      flush()
    },
    onTrack: { kind: 'track', trackId: keys.id, laneIndex: 0 } satisfies BrowserDropTarget,
  }
}

const gate = { kind: 'gate' as const, params: AUDIO_EFFECT_CONTRACTS.gate.createDefaultParams() }

type World = Awaited<ReturnType<typeof setup>>

const sampler: BrowserDragPayload = { kind: 'midi-instrument', instrument: 'sampler', label: 'Sampler' }
const newTrack: BrowserDropTarget = { kind: 'new-track' }

// One undo takes the whole drop back, one redo brings all of it back, twice over.
const expectOneStep = async (world: World, payload: BrowserDragPayload, target: BrowserDropTarget) => {
  const before = await world.stored()
  await world.drop(payload, target)
  flush()
  const after = await world.stored()
  expect(after).not.toEqual(before)

  for (let round = 0; round < 2; round += 1) {
    await world.undo()
    expect(await world.stored()).toEqual(before)
    expect(world.history.canUndo()).toBe(false)
    await world.redo()
    expect(await world.stored()).toEqual(after)
    expect(world.history.canRedo()).toBe(false)
  }

  expect(world.notices).toEqual([])

  return { before, after }
}

test('an instrument dropped on an empty track is one step', async () => {
  const world = await setup()
  const { after } = await expectOneStep(world, sampler, world.onTrack)

  expect(after.clips).toHaveLength(1)
  expect(after.devices.map((device) => device.effect)).toEqual(['instrument'])
  expect(world.opened).toEqual([world.keys.id])
})

test('an instrument dropped on a track with another one is one step that restores the old params', async () => {
  const world = await setup(synth(0.123))
  const { after } = await expectOneStep(world, sampler, world.onTrack)

  expect(after.clips).toHaveLength(1)
})

test('the same instrument dropped again adds only a clip', async () => {
  const world = await setup(synth(0.123))
  const { before, after } = await expectOneStep(world, { kind: 'midi-instrument', instrument: 'synth', label: 'Synth' }, world.onTrack)

  expect(after.devices).toEqual(before.devices)
  expect(after.clips).toHaveLength(1)
})

test('an instrument dropped on a new track is one step with the track, its color and the clip', async () => {
  const world = await setup()
  const { before, after } = await expectOneStep(world, sampler, newTrack)

  expect(after.tracks).toHaveLength(before.tracks.length + 1)
  expect(after.clips).toHaveLength(1)
})

test('an effect dropped on a new track is one step', async () => {
  const { after } = await expectOneStep(await setup(), { kind: 'audio-effect', effect: 'gate', label: 'Gate' }, newTrack)

  expect(after.devices.map((device) => device.effect)).toEqual(['gate'])
})

test('a chain dropped on a new track is one step', async () => {
  const { after } = await expectOneStep(await setup(), {
    kind: 'audio-effect-chain', label: 'Chain', chain: { id: 'chain', name: 'Chain', effects: [gate, { kind: 'utility' as const, params: AUDIO_EFFECT_CONTRACTS.utility.createDefaultParams() }] },
  }, newTrack)

  expect(after.devices).toHaveLength(2)
})

const arpeggiator: BrowserDragPayload = { kind: 'midi-effect', effect: 'arpeggiator', label: 'Arpeggiator' }

test('an arpeggiator is one step on a new track and on an existing one', async () => {
  await expectOneStep(await setup(), arpeggiator, newTrack)
  const world = await setup()
  await expectOneStep(world, arpeggiator, world.onTrack)
})

const preset: BrowserDragPayload = {
  kind: 'instrument-preset',
  label: 'Preset',
  preset: {
    id: 'preset', name: 'Preset',
    instrument: { kind: 'sampler', instanceId: 'instrument:preset', params: createDefaultSamplerParams() },
    midiEffects: [{ kind: 'arpeggiator', params: createDefaultArpeggiatorParams() }],
    audioEffects: [gate],
  },
}

test('a preset is one step on a new track and on a track with another instrument', async () => {
  const { after } = await expectOneStep(await setup(), preset, newTrack)
  expect(after.devices).toHaveLength(3)
  const world = await setup(synth(0.123))
  await expectOneStep(world, preset, world.onTrack)
})

test('Add MIDI Clip is one step', async () => {
  const world = await setup()
  const before = await world.stored()
  const added = world.insertActions.addMidiClipToTarget(world.keys.id, { startSec: 2, durationSec: 8 })
  // Pressed while the clip is saving.
  await world.undo()
  expect(await added).toBe(true)
  expect(await world.stored()).toEqual(before)
  await world.redo()
  expect((await world.stored()).clips.map((clip) => [clip.startSec, clip.duration])).toEqual([[2, 8]])
})

test('Undo pressed right after a drop takes back that drop', async () => {
  for (const target of ['track', 'new-track'] as const) {
    const world = await setup()
    await world.insertActions.addMidiClipToTarget(world.keys.id, { startSec: 20 })
    const before = await world.stored()
    const dropped = world.drop(sampler, target === 'track' ? world.onTrack : newTrack)
    await world.undo()
    await dropped
    expect(await world.stored()).toEqual(before)
    await world.redo()
    expect((await world.stored()).clips).toHaveLength(2)
  }
})

const openCopyDuringSave = (world: World) => {
  world.holds.instrument = async () => {
    world.holds.instrument = async () => {}

    world.open(world.copy.id, await visibleTracks(world.copy.id))
  }
}

test('a copy opened while the instrument saves gets nothing of the drop, and the original can undo it', async () => {
  const world = await setup(synth(0.123))
  const before = await world.stored()
  const copyBefore = await storedProject(world.copy.id)
  openCopyDuringSave(world)
  await world.drop(sampler, world.onTrack)

  expect(await storedProject(world.copy.id)).toEqual(copyBefore)
  expect(world.selectedClips).toEqual([])
  expect(world.opened).toEqual([])
  expect((await world.stored()).clips).toEqual([])

  world.open(world.project.id, await visibleTracks(world.project.id))
  await world.undo()
  expect(await world.stored()).toEqual(before)
})

test('a drop on a new track cut short by opening a copy leaves neither project changed', async () => {
  const world = await setup()
  const before = await world.stored()
  const copyBefore = await storedProject(world.copy.id)
  openCopyDuringSave(world)
  await world.drop(sampler, newTrack)

  expect(await storedProject(world.copy.id)).toEqual(copyBefore)
  expect(await world.stored()).toEqual(before)
  expect(world.tracks().map((track) => track.id)).toEqual((await visibleTracks(world.copy.id)).map((track) => track.id))
  expect(world.opened).toEqual([])
})

test('a clip that saves after a copy opened is not shown or selected there', async () => {
  const world = await setup()
  const shown = await visibleTracks(world.copy.id)
  const added = world.insertActions.addMidiClipToTarget(world.keys.id)
  world.open(world.copy.id, shown)
  await added

  expect(world.tracks().flatMap((track) => track.clips)).toEqual([])
  expect(world.selectedClips).toEqual([])
  world.open(world.project.id, await visibleTracks(world.project.id))
  await world.undo()
  expect((await world.stored()).clips).toEqual([])
})

const rejectSave = (world: World) => {
  world.holds.instrument = async () => { throw new Error('The engine refused.') }
}

test('a rejected save on an existing track says so once and leaves no step', async () => {
  const world = await setup(synth(0.123))
  const before = await world.stored()
  rejectSave(world)
  await world.drop(sampler, world.onTrack)
  flush()

  expect(await world.stored()).toEqual(before)
  expect(world.notices).toEqual(['The engine refused.'])
  expect(world.history.canUndo()).toBe(false)
})

test('a rejected save on a new track removes the track, says so once and leaves no step', async () => {
  const world = await setup()
  const before = await world.stored()
  rejectSave(world)
  await world.drop(sampler, newTrack)
  flush()

  expect(await world.stored()).toEqual(before)
  expect(world.tracks()).toHaveLength(before.tracks.length)
  expect(world.notices).toEqual(['The engine refused.'])
  expect(world.history.canUndo()).toBe(false)
})

test('an edit made elsewhere while a drop saves keeps its own step, after the drop', async () => {
  const world = await setup()
  const other = await world.repository.createTrack({ name: 'Other', kind: 'instrument' })
  world.open(world.project.id, await visibleTracks(world.project.id))
  const before = await world.stored()
  world.holds.instrument = async () => {
    world.holds.instrument = async () => {}

    await world.insertActions.addMidiClipToTarget(other.id)
  }

  await world.drop(sampler, world.onTrack)
  await world.undo()

  expect((await world.stored()).clips.map((clip) => clip.trackId)).toEqual([world.keys.id])
  await world.undo()
  expect(await world.stored()).toEqual(before)
})

test('a clip the user drags onto the new track during the drop is moved back before the track goes', async () => {
  const world = await setup()
  const mine = await world.repository.createClip({ trackId: world.keys.id, name: 'Mine', startSec: 0, duration: 1 })
  const before = await world.stored()
  world.open(world.project.id, await visibleTracks(world.project.id))
  world.holds.instrument = async () => {
    world.holds.instrument = async () => {}

    const created = world.tracks().at(-1)?.id ?? ''
    await world.repository.moveClips([{ clipId: mine.id, trackId: created, startSec: 30 }])
    world.showStored(await visibleTracks(world.project.id))
    const at = (trackId: string, startSec: number) => ({ trackRef: getTrackHistoryRef(world.tracks().find((track) => track.id === trackId)), startSec })
    world.history.pushHistory({
      type: 'clips-move', projectId: world.project.id, data: { moves: [{ clipRef: mine.historyRef, from: at(world.keys.id, 0), to: at(created, 30) }] },
    })
  }

  await world.drop(sampler, newTrack)
  await world.undo()
  expect((await world.stored()).clips.find((clip) => clip.id === mine.id)).toMatchObject({ trackId: world.keys.id, startSec: 0 })
  await world.undo()

  expect(await world.stored()).toEqual(before)
})

const once = <Result>(run: () => Promise<Result>) => {
  let ran = false

  return async () => {
    if (ran) return
    ran = true
    await run()
  }
}

const gateDrop: BrowserDragPayload = { kind: 'audio-effect', effect: 'gate', label: 'Gate' }
const newestTrackId = (world: World) => world.tracks().at(-1)?.id ?? ''
const withoutDevice = (state: Awaited<ReturnType<World['stored']>>, effect: string) => ({ ...state, devices: state.devices.filter((device) => device.effect !== effect) })

test('an effect the user adds during any save of a drop on a new track is a step above it', async () => {
  for (const save of ['instrument', 'clip'] as const) {
    const world = await setup()
    const before = await world.stored()
    world.holds[save] = once(() => world.insertActions.addAudioEffectToTarget(newestTrackId(world), 'gate'))
    await world.drop(sampler, newTrack)
    const after = await world.stored()
    expect(after.devices.map((device) => device.effect).sort()).toEqual(['gate', 'instrument'])

    await expectSteps(world, [before, withoutDevice(after, 'gate'), after])
  }
})

test('an effect the user adds to the same track during a drop is a step above it', async () => {
  const world = await setup(synth(0.123))
  const before = await world.stored()
  world.holds.instrument = once(() => world.insertActions.addAudioEffectToTarget(world.keys.id, 'gate'))
  await world.drop(sampler, world.onTrack)
  const after = await world.stored()

  await expectSteps(world, [before, withoutDevice(after, 'gate'), after])
})

test('a step of several edits that arrives during a drop stays one step', async () => {
  const world = await setup()
  const mine = await world.repository.createClip({ trackId: world.keys.id, name: 'Mine', startSec: 0, duration: 1 })
  world.open(world.project.id, await visibleTracks(world.project.id))
  const before = await world.stored()
  world.holds.instrument = once(async () => {
    await world.repository.moveClips([{ clipId: mine.id, trackId: world.keys.id, startSec: 30 }])
    const at = (startSec: number) => ({ trackRef: getTrackHistoryRef(world.keys), startSec })
    const move = (from: number, to: number) => ({ type: 'clips-move' as const, projectId: world.project.id, data: { moves: [{ clipRef: mine.historyRef, from: at(from), to: at(to) }] } })
    world.history.pushHistory({ type: 'section-edit', projectId: world.project.id, data: { entries: [move(0, 20), move(20, 30)] } })
  })
  await world.drop(sampler, world.onTrack)
  await world.undo()
  expect((await world.stored()).clips.find((clip) => clip.id === mine.id)).toMatchObject({ startSec: 0 })
  await world.undo()
  expect(await world.stored()).toEqual(before)
})

test('two drops at once are two steps, in the order they were made', async () => {
  const world = await setup()
  const before = await world.stored()
  const first = world.drop(sampler, newTrack)
  const second = world.drop(gateDrop, world.onTrack)
  await Promise.all([first, second])
  const after = await world.stored()

  await expectSteps(world, [before, withoutDevice(after, 'gate'), after])
})

test('a drop that hangs in one project holds nothing back in another', async () => {
  const world = await setup()
  let finish = () => {}
  const hang = new Promise<void>((resolve) => { finish = resolve })
  const before = await world.stored()
  const copyBefore = await storedProject(world.copy.id)
  world.holds.instrument = once(() => hang)
  const stalled = world.drop(sampler, world.onTrack)
  world.open(world.copy.id, await visibleTracks(world.copy.id))
  await world.drop(gateDrop, { kind: 'track', trackId: world.tracks()[0]?.id ?? '', laneIndex: 0 })
  expect(await storedProject(world.copy.id)).not.toEqual(copyBefore)
  await world.undo()
  expect(await storedProject(world.copy.id)).toEqual(copyBefore)

  finish()
  await stalled
  world.open(world.project.id, await visibleTracks(world.project.id))
  await world.undo()
  expect(await world.stored()).toEqual(before)
})

test('an effect drop does not wait for an instrument that is still saving', async () => {
  const world = await setup()
  let finish = () => {}
  const hang = new Promise<void>((resolve) => { finish = resolve })
  world.holds.instrument = once(() => hang)
  const stalled = world.drop(sampler, world.onTrack)
  await world.drop(gateDrop, newTrack)
  expect((await world.stored()).devices.map((device) => device.effect)).toEqual(['gate'])
  finish()
  await stalled
})

test('a preset whose instrument fails records the arpeggiator it saved', async () => {
  const world = await setup(synth(0.123))
  const before = await world.stored()
  rejectSave(world)
  await world.drop(preset, world.onTrack)
  const after = await world.stored()
  expect(after.devices.map((device) => device.effect).sort()).toEqual(['arp', 'instrument'])

  await expectSteps(world, [before, after])
})

test('a failed drop keeps a new track the user changed, and undo can still remove it', async () => {
  const uses: Array<(world: World, trackId: string) => Promise<object | null | undefined>> = [
    (world, trackId) => world.repository.updateTrack({ trackId, name: 'Mine' }),
    (world, trackId) => world.repository.updateTrack({ trackId, volume: 0.3 }),
    (world, trackId) => world.repository.createClip({ trackId, name: 'Mine', startSec: 0, duration: 1 }),
  ]

  for (const use of uses) {
    const world = await setup()
    const before = await world.stored()
    world.holds.instrument = async () => {
      await use(world, newestTrackId(world))
      throw new Error('The engine refused.')
    }

    await world.drop(sampler, newTrack)
    flush()
    expect((await world.stored()).tracks).toHaveLength(before.tracks.length + 1)
    await world.undo()
    expect(await world.stored()).toEqual(before)
  }
})

test('a history saved while a drop is under way holds only the finished steps', async () => {
  const world = await setup()
  world.holds.instrument = once(async () => {
    await world.insertActions.addAudioEffectToTarget(world.keys.id, 'gate')
    await flushLocalProjectPendingWrites(world.project.id, { excludeKinds: ['effects'] })
    const saved = await loadLocalHistory(world.project.id)
    expect(saved?.undo.map((entry) => entry.type)).toEqual(['device-insert'])
  })
  await world.drop(sampler, world.onTrack)
  expect(world.notices).toEqual([])
  await flushLocalProjectPendingWrites(world.project.id, { excludeKinds: ['effects'] })
  expect((await loadLocalHistory(world.project.id))?.undo).toHaveLength(2)
})

test('a track added with the command goes back to its place', async () => {
  const world = await setup()
  const before = await world.stored()
  await world.timelineActions.createTimelineTrack({ kind: 'instrument' })
  flush()

  await expectSteps(world, [before, await world.stored()])
})

test('an arpeggiator added from the panel or the browser is one step', async () => {
  const world = await setup()
  const before = await world.stored()
  await world.insertActions.addArpeggiatorToTarget(world.keys.id)
  await flushLocalProjectPendingWrites(world.project.id)
  flush()
  const after = await world.stored()
  expect(after.devices.map((device) => device.effect)).toEqual(['arp'])

  await expectSteps(world, [before, after])
})

test('an arpeggiator that saves after a copy opened leaves no step there', async () => {
  const world = await setup()
  const shown = await visibleTracks(world.copy.id)
  const added = world.insertActions.addArpeggiatorToTarget(world.keys.id)
  world.open(world.copy.id, shown)
  await added
  await flushLocalProjectPendingWrites(world.project.id)
  flush()

  expect((await world.stored()).devices.map((device) => device.effect)).toEqual(['arp'])
  expect(world.history.canUndo()).toBe(false)
})
