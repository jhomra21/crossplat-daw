import {
  automationTargetKey,
  type AutomationEnvelope,
  type AutomationPoint,
  type AutomationTarget,
} from '@daw-browser/shared'
import { afterEach, expect, test } from 'bun:test'
import { createFxTestAudio } from '../test-support/fx-runtime-test-audio'
import { AudioEngine } from './audio-engine'

// The Web Audio graph is built late, when something starts monitoring. Whatever it then holds must equal what a graph
// that had been there all along would hold.

const restores: Array<() => void> = []

afterEach(() => {
  for (const restore of restores.splice(0)) restore()
})

const harness = () => {
  const audio = createFxTestAudio()
  Object.assign(audio.context, {
    state: 'running',
    baseLatency: 0,
    addEventListener: () => {},
    removeEventListener: () => {},
    close: async () => {},
    createBuffer: (_channels: number, length: number) => ({ getChannelData: () => new Float32Array(length) }),
  })
  const original = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext')
  Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: class { constructor() { return audio.context } } })
  const engine = new AudioEngine()
  engine.ensureAudio()

  restores.push(() => {
    engine.close()
    audio.restore()

    if (original) Object.defineProperty(globalThis, 'AudioContext', original)
    else Reflect.deleteProperty(globalThis, 'AudioContext')
  })

  const mixer = Reflect.get(engine, 'mixer')
  const masterGain = Reflect.get(engine, 'masterGain')

  return {
    audio,
    engine,
    mixer,
    masterGain,
    monitor: (trackId: string): (() => void) => {
      const disconnect = mixer.connectRecordingMonitor(trackId, audio.context.createGain())
      Reflect.get(engine, 'syncMasterFx').call(engine)

      return () => {
        disconnect()
        Reflect.get(engine, 'syncMasterFx').call(engine)
      }
    },
    trackVolume: (trackId: string) => mixer.resolveTrackAutomationBindings(trackId, 'volume')[0]?.param,
    masterChainConnected: () => audio.connections().some((connection) => connection.source === masterGain),
  }
}

const track = (id: string) => ({ id, name: id, volume: 0.8, clips: [] })

const point = (timeSec: number, value: number): AutomationPoint => ({ id: `p-${timeSec}`, timeSec, value, interpolation: 'linear' })

const lane = (target: AutomationTarget, parameterId: string, points: AutomationPoint[]): AutomationEnvelope => ({
  id: parameterId,
  projectId: 'project',
  target,
  targetKey: automationTargetKey(target, parameterId),
  parameterId,
  enabled: true,
  points,
  updatedAt: 1,
})

test('monitoring and mixer refreshes keep the master volume', () => {
  const { engine, masterGain, monitor } = harness()
  engine.setMasterVolume(0.25)
  engine.updateTrackGains([track('a')])
  const disconnect = monitor('a')

  expect(masterGain.gain.value).toBe(0.25)
  disconnect()
  engine.updateTrackGains([track('a'), track('b')])
  expect(masterGain.gain.value).toBe(0.25)
})

test('master volume automation is not overwritten, and the fader value returns when the lane goes', () => {
  const { engine, masterGain, monitor } = harness()
  engine.setMasterVolume(0.5)
  engine.updateTrackGains([track('a')])
  engine.setAutomationEnvelopes([lane({ kind: 'master' }, 'volume', [point(0, 0.1)])])
  engine.applyAutomationAtTimelineSec(0)
  monitor('a')
  engine.updateTrackGains([track('a')])

  expect(masterGain.gain.value).toBe(0.1)
  engine.setAutomationEnvelopes([])
  expect(masterGain.gain.value).toBe(0.5)
})

test('each metronome toggle leaves no connection out of the master input', () => {
  const { engine, masterChainConnected } = harness()
  engine.setMetronomeEnabled(true)
  expect(masterChainConnected()).toBe(true)
  engine.setMetronomeEnabled(false)
  expect(masterChainConnected()).toBe(false)
})
