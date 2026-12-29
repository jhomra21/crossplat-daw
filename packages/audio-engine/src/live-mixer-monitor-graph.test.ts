import { createDefaultDelayParams, createDefaultReverbParams } from '@daw-browser/shared'
import { afterEach, expect, test } from 'bun:test'
import { createFxTestAudio } from '../test-support/fx-runtime-test-audio'
import { createLiveWorkletBudget } from './effects/live-worklet-budget'
import type { AudioEffectRuntimeInstance } from './effects/runtime-instance'
import { createLiveMixerRuntime } from './live-mixer-runtime'

// Playback runs in the portable or native core. The Web Audio graph only carries the recording monitor, so it must
// exist for the monitored track and what that track routes into, and only while monitoring.

const restores: Array<() => void> = []

afterEach(() => {
  for (const restore of restores.splice(0)) restore()
})

const harness = () => {
  const audio = createFxTestAudio()
  const disposedSynths: string[] = []

  const mixer = createLiveMixerRuntime({
    ensureAudio: () => {},
    getAudioContext: () => audio.context,
    getMasterInput: () => audio.masterInput,
    getDestination: () => null,
    disposeSynthTrack: (trackId) => disposedSynths.push(trackId),
    getMasterFx: () => ({}),
    getFaultGeneration: () => 0,
    workletBudget: createLiveWorkletBudget(8),
  })

  restores.push(() => {
    mixer.clear()
    audio.restore()
  })

  const source = audio.context.createGain()

  const reachesMaster = () => {
    const connections = audio.connections()
    const seen = new Set<object>([source])
    const queue: object[] = [source]

    for (const node of queue) {
      for (const connection of connections) {
        if (connection.source !== node || seen.has(connection.target)) continue
        seen.add(connection.target)
        queue.push(connection.target)
      }
    }

    return seen.has(audio.masterInput)
  }

  // Longer than any tail here.
  const ringOut = () => audio.advanceTo(audio.context.currentTime + 100)

  return { audio, mixer, source, disposedSynths, reachesMaster, ringOut }
}

const track = (id: string, routing: { outputTargetId?: string; channelRole?: 'return' | 'group'; sends?: Array<{ targetId: string; amount: number }> } = {}) => (
  { id, name: id, volume: 1, clips: [], ...routing }
)

const reverbNamed = (id: string): AudioEffectRuntimeInstance => ({ id, kind: 'reverb', params: createDefaultReverbParams() })
const reverb = reverbNamed('reverb-1')
const delay: AudioEffectRuntimeInstance = { id: 'delay-1', kind: 'delay', params: createDefaultDelayParams() }

test('mixer updates and effect chains build no Web Audio nodes without a monitor', async () => {
  const { audio, mixer } = harness()
  mixer.updateTrackGains([track('a'), track('b')])

  expect(await mixer.setTrackFxInstances('a', [reverb])).toBe('dropped')
  expect(mixer.resolveTrackAutomationBindings('a', 'volume')).toEqual([])
  expect(audio.connections()).toEqual([])
  expect(audio.liveWorkletCount()).toBe(0)
})

test('a monitor builds only its own route, with effects, and releases it when it ends', async () => {
  const { audio, mixer, source, reachesMaster, ringOut } = harness()
  mixer.updateTrackGains([
    track('a', { outputTargetId: 'group', sends: [{ targetId: 'return', amount: 0.5 }] }),
    track('group', { channelRole: 'group' }),
    track('return', { channelRole: 'return' }),
    track('unrelated'),
  ])

  for (const id of ['a', 'group', 'return', 'unrelated']) {
    await mixer.setTrackFxInstances(id, [reverbNamed(`${id}-reverb`)])
  }

  const disconnect = mixer.connectRecordingMonitor('a', source)
  await Bun.sleep(0)

  expect(audio.liveWorkletCount()).toBe(3)
  expect(reachesMaster()).toBe(true)

  disconnect()
  ringOut()

  expect(audio.liveWorkletCount()).toBe(0)
  expect(audio.connections()).toEqual([])
})

test('the chain asked for while monitoring is off is installed on the next monitor', async () => {
  const { audio, mixer, source, ringOut } = harness()
  mixer.updateTrackGains([track('a')])
  await mixer.setTrackFxInstances('a', [reverb])
  mixer.connectRecordingMonitor('a', source)()
  await Bun.sleep(0)
  ringOut()

  await mixer.setTrackFxInstances('a', [delay])
  mixer.connectRecordingMonitor('a', source)
  await Bun.sleep(0)

  expect(audio.liveWorkletCount()).toBe(1)
  expect(audio.delayNode()).toBeDefined()
})

test('a second monitor on a track keeps the route until both end', async () => {
  const { audio, mixer, source, reachesMaster, ringOut } = harness()
  mixer.updateTrackGains([track('a')])
  await mixer.setTrackFxInstances('a', [reverb])
  const other = audio.context.createGain()
  const disconnectFirst = mixer.connectRecordingMonitor('a', source)
  const disconnectSecond = mixer.connectRecordingMonitor('a', other)
  await Bun.sleep(0)

  disconnectSecond()
  disconnectSecond()

  expect(reachesMaster()).toBe(true)
  expect(audio.liveWorkletCount()).toBe(1)

  disconnectFirst()
  ringOut()

  expect(audio.liveWorkletCount()).toBe(0)
})

test('a monitor that ends while its chain is installing leaves no worklet behind', async () => {
  const { audio, mixer, source, ringOut } = harness()
  mixer.updateTrackGains([track('a')])
  await mixer.setTrackFxInstances('a', [reverb])

  mixer.connectRecordingMonitor('a', source)()
  await Bun.sleep(0)
  ringOut()

  expect(audio.liveWorkletCount()).toBe(0)
  expect(audio.connections()).toEqual([])
})

const fed = { sends: [{ targetId: 'return', amount: 0.5 }] }

const silencers = [
  ['muting', [{ ...track('a', fed), muted: true }, track('other')]],
  ['soloing another track over', [track('a', fed), { ...track('other'), soloed: true }]],
  ['removing the send of', [track('a'), track('other')]],
  ['rerouting', [track('a', { outputTargetId: 'other' }), track('other', { channelRole: 'group' })]],
] as const

for (const [action, next] of silencers) {
  test(`${action} the only monitored track keeps the return and its tail`, async () => {
    const { audio, mixer, source, ringOut } = harness()
    const returnTrack = track('return', { channelRole: 'return' })
    mixer.updateTrackGains([track('a', fed), track('other'), returnTrack])
    await mixer.setTrackFxInstances('return', [reverb])
    const disconnect = mixer.connectRecordingMonitor('a', source)
    await Bun.sleep(0)

    mixer.updateTrackGains([...next, returnTrack])

    expect(audio.liveWorkletCount()).toBe(1)
    expect(mixer.getTrackOutput('return')).toBeDefined()

    disconnect()
    ringOut()

    expect(audio.liveWorkletCount()).toBe(0)
    expect(audio.connections()).toEqual([])
  })
}

test('removing a track that is not monitored disposes its instrument', () => {
  const { mixer, disposedSynths } = harness()
  mixer.updateTrackGains([track('a'), track('b')])
  mixer.updateTrackGains([track('b')])

  expect(disposedSynths).toEqual(['a'])
})
