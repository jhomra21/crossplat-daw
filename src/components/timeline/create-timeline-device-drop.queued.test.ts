// A cloud drop whose write waits in the outbox: its undo step must not exist before the server has the device, nor when the
// server refuses it. It still belongs below what the user did meanwhile. The outbox and the history are the real ones.
import 'fake-indexeddb/auto'
import { afterEach, expect, test } from 'bun:test'
import { createSignal, flush } from 'solid-js'
import { AudioEngine } from '@daw-browser/audio-engine/audio-engine'
import { AUDIO_EFFECT_CONTRACTS } from '@daw-browser/shared'
import type { Track } from '@daw-browser/timeline-core/types'

import { createEffectsPanelAudioDevice } from '~/components/timeline/create-effects-panel-audio-effects-state'
import { createTimelineDeviceDrop } from '~/components/timeline/create-timeline-device-drop'
import { useTimelineHistory } from '~/hooks/useTimelineHistory'
import { convexApi, convexClient } from '~/lib/convex'
import { flushSharedOutbox, setSharedOutboxRuntimeForTesting } from '~/lib/shared-outbox'
import type { TimelineDeviceInsertActions } from '~/lib/timeline-device-insert-actions'
import type { BeginStep, HistoryEntry } from '~/lib/undo/types'
import { createFlushedRoot } from '~/test-support/create-flushed-root'
import { installFetch } from '~/test-support/install-fetch'
import { unusedHistoryActions } from '~/test-support/unused-history-actions'

const noop = () => undefined
const userId = 'user-1'
let teardown: Array<() => void> = []

afterEach(() => {
  for (const dispose of teardown.reverse()) dispose()
  teardown = []
})

const refused = async (): Promise<never> => { throw new Error('Not used by an effect drop.') }

const setup = (shownTracks?: Track[]) => {
  const cloud = `cloud-${crypto.randomUUID()}`
  const [projectId, setProjectId] = createSignal(cloud)
  const undone: HistoryEntry[] = []
  const committed = Promise.withResolvers<void>()
  let answer = (_operation: string) => 503

  teardown.push(installFetch(async (_input, init) => {
    const status = answer(String(init?.body))

    return status === 200
      ? Response.json({ status: 'applied', effectId: 'effect-1', revision: 1 })
      : new Response('unavailable', { status })
  }))

  const track: Track = { id: 'track-1', historyRef: 'track-1', name: 'Track', volume: 1, clips: [], channelRole: 'track' }

  const engine = new AudioEngine()
  engine.setTrackFxInstances = async () => 'applied'

  const device = createFlushedRoot((dispose) => {
    teardown.push(dispose)

    return createEffectsPanelAudioDevice({
      audioEngine: () => engine, projectId: () => cloud, userId: () => userId, roomEffects: () => [], canWriteCurrentTargetEffects: () => true,
    }, () => track.id, () => track)
  })

  const actions: TimelineDeviceInsertActions = {
    addMidiClip: refused, addMidiClipToTarget: refused, canAddMidiClipToTarget: () => true,
    addArpeggiator: noop, addArpeggiatorToTarget: refused, canAddArpeggiatorToTarget: () => true, saveArpeggiatorForTarget: refused,
    addAudioEffectToTarget: device.addByKindToTarget, canAddAudioEffectToTarget: () => true,
    addAudioEffectChainToTarget: (targetId, chain, index, record) => device.addChainToTarget(targetId, chain.effects, index, record),
    canAddAudioEffectChainToTarget: () => true,
    addEq: noop, addCompressor: noop, addSaturator: noop, addDelay: noop, addReverb: noop,
    saveDefaultInstrumentForTarget: refused, saveInstrumentForTarget: refused, canSetInstrumentForTarget: () => true,
    canWrite: true, canAddMidiClip: true, canAddArpeggiator: true, canAddEq: true, canAddCompressor: true, canAddSaturator: true, canAddDelay: true, canAddReverb: true,
  }

  const world = createFlushedRoot((dispose) => {
    teardown.push(dispose)

    const history = useTimelineHistory({
      projectId, userId: () => userId, getTracks: () => [track], convexClient, convexApi,
      grantTrackWrite: noop, grantClipWrite: noop, persistLocalMix: noop, getActions: () => unusedHistoryActions,
      replay: {
        undo: async (entry) => {
          undone.push(entry)

          return { applied: true, skipped: [] }
        },
        redo: async () => ({ applied: true, skipped: [] }),
      },
    })

    const beginStep: BeginStep = (id) => {
      const step = history.beginStep(id)

      return {
        commit: (...args) => {
          step.commit(...args)
          committed.resolve()
        },
        cancel: step.cancel,
      }
    }

    const drop = createTimelineDeviceDrop({
      projectId, mountedProjectGeneration: () => 1, tracks: () => shownTracks ?? [track], deviceInsertActions: () => actions,
      createTimelineTrack: async () => track, removeCreatedTrack: async () => true, openEffectsForTarget: noop,
      beginStep, trackEdit: history.trackEdit, notify: noop,
    })

    return { history, drop }
  })

  return {
    ...world, cloud, undone,
    open: (id: string) => {
      setProjectId(id)
      flush()
    },
    settle: async (statusOf: (operation: string) => number) => {
      answer = statusOf
      setSharedOutboxRuntimeForTesting({ now: () => Date.now() + 3_600_000 })
      teardown.push(() => { setSharedOutboxRuntimeForTesting(undefined) })
      await flushSharedOutbox(cloud, userId)
      await committed.promise
      flush()
    },
    undo: async () => {
      await world.history.handleUndo()
      flush()
    },
  }
}

const utility = { kind: 'audio-effect', effect: 'utility', label: 'Utility' } as const

for (const target of [{ kind: 'track', trackId: 'track-1', laneIndex: 0 }, { kind: 'new-track' }] as const) {
  const step = target.kind === 'new-track' ? 'track-duplicate' : 'device-insert'

  test(`a queued effect on a ${target.kind} is a step once the server has it, below what the user did meanwhile`, async () => {
    const world = setup()
    await world.drop(utility, target)
    flush()
    expect(world.history.canUndo()).toBe(false)
    world.history.pushHistory({ type: 'clips-move', projectId: world.cloud, data: { moves: [] } })
    world.open('cloud-elsewhere')
    await world.settle(() => 200)
    world.open(world.cloud)
    await world.undo()
    await world.undo()

    expect(world.undone.map((entry) => entry.type)).toEqual(['clips-move', step])
  })
}

test('a step undone while an effect is queued can still be redone once the server has the effect', async () => {
  const world = setup()
  await world.drop(utility, { kind: 'track', trackId: 'track-1', laneIndex: 0 })
  world.history.pushHistory({ type: 'clips-move', projectId: world.cloud, data: { moves: [] } })
  await world.undo()
  await world.settle(() => 200)
  expect(world.history.canRedo()).toBe(true)
  await world.history.handleRedo()
  await world.undo()
  await world.undo()
  expect(world.undone.map((entry) => entry.type)).toEqual(['clips-move', 'clips-move', 'device-insert'])
})

test('a queued effect the server refuses leaves no step', async () => {
  const existing = setup()
  await existing.drop(utility, { kind: 'track', trackId: 'track-1', laneIndex: 0 })
  await existing.settle(() => 403)
  expect(existing.history.canUndo()).toBe(false)
})

test('a new track whose queued effect the server refuses has a step without it', async () => {
  const created = setup()
  await created.drop(utility, { kind: 'new-track' })
  await created.settle(() => 403)
  await created.undo()
  expect(created.undone.map((entry) => entry.type === 'track-duplicate' && entry.data.effects?.audioEffects)).toEqual([undefined])
})

const chain = {
  kind: 'audio-effect-chain', label: 'Chain',
  chain: {
    id: 'chain', name: 'Chain', effects: [
      { kind: 'gate' as const, params: AUDIO_EFFECT_CONTRACTS.gate.createDefaultParams() },
      { kind: 'utility' as const, params: AUDIO_EFFECT_CONTRACTS.utility.createDefaultParams() },
    ],
  },
} as const

const refuseGate = (operation: string) => operation.includes('effects.setGateParams') ? 403 : 200

test('a chain of which the server refuses one queued effect has a step with the other one', async () => {
  const existing = setup()
  await existing.drop(chain, { kind: 'track', trackId: 'track-1', laneIndex: 0 })
  await existing.settle(refuseGate)
  await existing.undo()
  expect(existing.undone.map((entry) => entry.type === 'device-insert' && entry.data.device)).toMatchObject([{ effectKind: 'utility' }])
})

test('a new track has the queued effects of a chain the server took in its step', async () => {
  const created = setup()
  await created.drop(chain, { kind: 'new-track' })
  await created.settle(refuseGate)
  await created.undo()
  expect(created.undone.map((entry) => entry.type === 'track-duplicate' && entry.data.effects?.audioEffects?.map(({ effect }) => effect))).toEqual([['utility']])
})

test('a new track the project does not show yet keeps the place it was created in', async () => {
  const world = setup([{ id: 'track-0', historyRef: 'track-0', name: 'First', volume: 1, clips: [], channelRole: 'track' }])
  await world.drop(utility, { kind: 'new-track' })
  await world.settle(() => 200)
  await world.undo()
  expect(world.undone.map((entry) => entry.type === 'track-duplicate' && entry.data.track.index)).toEqual([1])
})
