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
import { createLocalProject } from '~/lib/local-project-db'
import { duplicateLocalProject } from '~/lib/project-copy'
import { createSamplerBufferSync } from '~/lib/sampler-buffer-sync'
import type { BrowserDragPayload, BrowserDropTarget } from '~/lib/timeline-browser/browser-drag-types'
import type { TimelineDeviceInsertActions } from '~/lib/timeline-device-insert-actions'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { toLocalTimelineClip, toLocalTimelineTrack } from '~/lib/timeline-repository/track-row-adapter'
import type { Deps } from '~/lib/undo/exec'
import { getTrackHistoryRef } from '~/lib/undo/refs'
import { createFlushedRoot, mountElement } from '~/test-support/create-flushed-root'
import { unusedHistoryActions } from '~/test-support/unused-history-actions'

const noop = () => undefined
let teardown: Array<() => void> = []

afterEach(() => {
  for (const dispose of teardown.reverse()) dispose()
  teardown = []
})

const synth = (gain: number): TrackInstrumentParams => ({ kind: 'synth', instanceId: `instrument:${crypto.randomUUID()}`, params: { ...createDefaultSynthParams(), gain } })

const storedProject = async (projectId: string) => {
  const { tracks, clips } = await createLocalTimelineRepository(projectId).loadSnapshot()
  const devices = await listLocalEffects(projectId)

  // A replay writes the defaults of optional fields out; reading them absent means the same.
  const defaults = { pan: 0, collapsed: false, leftPadSec: 0, bufferOffsetSec: 0, midiOffsetBeats: 0 }

  const withDefaults = <Row extends { createdAt: number; updatedAt: number; controlColorExplicit?: boolean }>(
    { createdAt: _created, updatedAt: _updated, controlColorExplicit: _explicit, ...row }: Row,
  ) => {
    const known = JSON.parse(JSON.stringify(row))

    return { ...row, ...defaults, ...known }
  }

  return {
    tracks: tracks.map(withDefaults),
    clips: clips.map(withDefaults),
    devices: devices
      // The instrument and the arpeggiator have fixed places; only the effects are ordered.
      .map(({ updatedAt: _updated, index, ...device }) => ({ ...device, index: device.instanceId ? index ?? 0 : undefined }))
      .toSorted((left, right) => left.id.localeCompare(right.id)),
  }
}

const visible = async (projectId: string): Promise<Track[]> => {
  const { tracks, clips } = await createLocalTimelineRepository(projectId).loadSnapshot()

  return tracks.map((track) => ({ ...toLocalTimelineTrack(track), clips: clips.filter((clip) => clip.trackId === track.id).map(toLocalTimelineClip) }))
}

const setup = async (instrument?: TrackInstrumentParams) => {
  const project = await createLocalProject(`Drop ${crypto.randomUUID()}`)
  const repository = createLocalTimelineRepository(project.id)
  const keys = await repository.createTrack({ name: 'Keys', kind: 'instrument', color: '#336699' })

  if (instrument) await setLocalEffect(project.id, keys.id, 'instrument', instrument)
  const copy = await duplicateLocalProject(project.id)

  const [projectId, setProjectId] = createSignal(project.id)
  const [generation, setGeneration] = createSignal(1)
  const [tracks, setTracks] = createSignal(await visible(project.id))
  const notices: string[] = []
  const opened: string[] = []
  const selectedClips: string[] = []
  const engine = new AudioEngine()
  const holds = { instrument: async () => {} }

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
    refreshLocalTimeline: async () => { setTracks(await visible(projectId())) },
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

    const { pushHistory, trackEdit, groupHistory } = history
    const selection = useTimelineSelectionState({ projectId, tracks })

    const timelineActions = useTimelineActions({
      tracks,
      room: { projectId, setProjectId: noop, userId: () => 'local' },
      creation: {
        selection, insertLocalTrack, removeLocalTrack, replaceLocalClip: noop, updateLocalTrack: noop,
        removeCloudTrack: async () => undefined, grantTrackWrite: noop, pushHistory, trackEdit, applyNewHistoryEntry: history.applyNewEntry,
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
          onDeviceInsertActionsChange: (next) => { actions = next },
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
      removeLocalTrack,
      removeCloudTrack: async () => undefined,
      openEffectsForTarget: (targetId) => { opened.push(targetId) },
      groupHistory,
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
  await insertActions.flushInstrumentWrites()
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

    world.open(world.copy.id, await visible(world.copy.id))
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

  world.open(world.project.id, await visible(world.project.id))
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
  expect(world.tracks().map((track) => track.id)).toEqual((await visible(world.copy.id)).map((track) => track.id))
  expect(world.opened).toEqual([])
})

test('a clip that saves after a copy opened is not shown or selected there', async () => {
  const world = await setup()
  const added = world.insertActions.addMidiClipToTarget(world.keys.id)
  world.open(world.copy.id, await visible(world.copy.id))
  await added

  expect(world.tracks().flatMap((track) => track.clips)).toEqual([])
  expect(world.selectedClips).toEqual([])
  world.open(world.project.id, await visible(world.project.id))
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
  world.open(world.project.id, await visible(world.project.id))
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
  world.open(world.project.id, await visible(world.project.id))
  world.holds.instrument = async () => {
    world.holds.instrument = async () => {}

    const created = world.tracks().at(-1)?.id ?? ''
    await world.repository.moveClips([{ clipId: mine.id, trackId: created, startSec: 30 }])
    world.showStored(await visible(world.project.id))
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
