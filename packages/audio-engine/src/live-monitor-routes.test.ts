import type { AudioEffectRuntimeInstance } from './effects/runtime-instance'
import { afterEach, describe, expect, test } from 'bun:test'
import { compressorInstance, createFxTransitionHarness, delayInstance, reverbInstance, saturatorInstance, staticGateInstance } from '../test-support/fx-runtime-test-audio'

// What a monitored signal passes on its way out, at each moment, read from the connections themselves.

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

type Routing = {
  outputTargetId?: string
  channelRole?: 'return' | 'group'
  sends?: Array<{ targetId: string; amount: number; tap?: 'pre-fx' | 'pre-fader' | 'post-fader' }>
}

const track = (id: string, routing: Routing = {}) => ({ id, name: id, volume: 1, clips: [], ...routing })

const gate = staticGateInstance(-40, 4)
const saturator = saturatorInstance(6)
const reverb = reverbInstance(true, 0.3)
const delay = delayInstance(100, 0.2)

describe('a send taken before the effects', () => {
  const sendingBeforeFx = () => {
    const created = createFxTransitionHarness('track')
    cleanups.push(created.close)
    const source = created.audio.context.createGain()
    created.track.updateTrackGains([track('t', { sends: [{ targetId: 'return', amount: 0.5, tap: 'pre-fx' }] }), track('return', { channelRole: 'return' })])
    created.track.connectRecordingMonitor('t', source)

    return { ...created, source, routes: () => created.audio.routes(source, created.audio.masterInput).toSorted() }
  }

  test('survives every rebuild of the chain after it', async () => {
    const { routes, set, timers, track: mixer } = sendingBeforeFx()
    await mixer.setTrackFxInstances('return', [delay])
    timers.run()

    for (const chain of [[gate], [gate, saturator], [], [reverb]] satisfies AudioEffectRuntimeInstance[][]) {
      await set(chain)
      timers.run()
      const own = chain.map(({ kind }) => kind)
      expect(routes()).toEqual([['delay'], own].toSorted())
    }
  })

  test('keeps sounding while the chain after it swaps', async () => {
    const { audio, routes, set, timers, track: mixer } = sendingBeforeFx()
    await mixer.setTrackFxInstances('return', [delay])
    timers.run()
    await set([compressorInstance(-18)])
    expect(routes()).toEqual([['delay']])
    audio.failNextConnection()
    expect(() => timers.run()).toThrow('Audio connection failed.')
    expect(routes()).toEqual([['delay']])
  })
})
