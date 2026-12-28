// A cloud drop whose write waits in the outbox: its undo step must not exist before the server has the device, nor when the
// server refuses it. It still belongs below what the user did meanwhile. The outbox and the history are the real ones.
import 'fake-indexeddb/auto'
import { afterEach, expect, test } from 'bun:test'
import { createSignal, flush } from 'solid-js'
import { AUDIO_EFFECT_CONTRACTS } from '@daw-browser/shared'
import type { Track } from '@daw-browser/timeline-core/types'

import { createTimelineDeviceDrop } from '~/components/timeline/create-timeline-device-drop'
import { settledEffectWrite } from '~/components/timeline/effect-publication-result'
import { useTimelineHistory } from '~/hooks/useTimelineHistory'
import { convexApi, convexClient } from '~/lib/convex'
import { flushSharedOutbox, setSharedOutboxRuntimeForTesting } from '~/lib/shared-outbox'
import { publishDurableEffectsOperation } from '~/lib/shared-outbox-publishers'
import type { TimelineDeviceInsertActions } from '~/lib/timeline-device-insert-actions'
import type { HistoryEntry } from '~/lib/undo/types'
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

const setup = () => {
  const cloud = `cloud-${crypto.randomUUID()}`
  const [projectId, setProjectId] = createSignal(cloud)
  const undone: HistoryEntry[] = []
  const answer = { status: 503 }
  const settled: Promise<boolean>[] = []

  teardown.push(installFetch(async () => answer.status === 200
    ? Response.json({ status: 'applied', effectId: 'effect-1', revision: 1 })
    : new Response('unavailable', { status: answer.status })))

  const track: Track = { id: 'track-1', historyRef: 'track-1', name: 'Track', volume: 1, clips: [], channelRole: 'track' }

  const actions: TimelineDeviceInsertActions = {
    addMidiClip: refused, addMidiClipToTarget: refused, canAddMidiClipToTarget: () => true,
    addArpeggiator: noop, addArpeggiatorToTarget: refused, canAddArpeggiatorToTarget: () => true, saveArpeggiatorForTarget: refused,
    addAudioEffectToTarget: async (_targetId, _effect, _index, record) => {
      const params = AUDIO_EFFECT_CONTRACTS.utility.createDefaultParams()

      const published = await publishDurableEffectsOperation({
        projectId: cloud, userId, operation: { kind: 'effects.setUtilityParams', payload: { trackId: track.id, instanceId: 'utility-1', params } },
      })

      const queued = settledEffectWrite(cloud, userId, published.entryId)
      settled.push(queued)
      record?.({ effects: [{ effect: 'utility', instanceId: 'utility-1', index: 0, params }], queued })

      return true
    },
    canAddAudioEffectToTarget: () => true, addAudioEffectChainToTarget: refused, canAddAudioEffectChainToTarget: () => true,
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

    const drop = createTimelineDeviceDrop({
      projectId, mountedProjectGeneration: () => 1, tracks: () => [track], deviceInsertActions: () => actions,
      createTimelineTrack: async () => track, removeCreatedTrack: async () => true, openEffectsForTarget: noop,
      beginStep: history.beginStep, trackEdit: history.trackEdit, notify: noop,
    })

    return { history, drop }
  })

  return {
    ...world, cloud, undone,
    open: (id: string) => {
      setProjectId(id)
      flush()
    },
    settle: async (status: number) => {
      answer.status = status
      setSharedOutboxRuntimeForTesting({ now: () => Date.now() + 3_600_000 })
      teardown.push(() => { setSharedOutboxRuntimeForTesting(undefined) })
      await flushSharedOutbox(cloud, userId)
      await Promise.all(settled)
      // The drop's own continuation runs after ours.
      await Promise.resolve()
      await Promise.resolve()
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
    await world.settle(200)
    world.open(world.cloud)
    await world.undo()
    await world.undo()

    expect(world.undone.map((entry) => entry.type)).toEqual(['clips-move', step])
  })
}

test('a queued effect the server refuses leaves no step', async () => {
  const existing = setup()
  await existing.drop(utility, { kind: 'track', trackId: 'track-1', laneIndex: 0 })
  await existing.settle(403)
  expect(existing.history.canUndo()).toBe(false)
})

test('a new track whose queued effect the server refuses has a step without it', async () => {
  const created = setup()
  await created.drop(utility, { kind: 'new-track' })
  await created.settle(403)
  await created.undo()
  expect(created.undone.map((entry) => entry.type === 'track-duplicate' && entry.data.effects?.audioEffects)).toEqual([undefined])
})
