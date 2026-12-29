import { AudioEngine } from '../src/audio-engine'
import { createFxTestAudio } from './fx-runtime-test-audio'

// The whole engine on the fake audio objects. `clicks` are the start times of the metronome clicks that were scheduled
// and not stopped again.
export const createEngineTestAudio = () => {
  const audio = createFxTestAudio()
  const events = new EventTarget()
  const clicks = new Set<{ startsAt: number }>()
  const createSource = audio.context.createGain
  let closes = 0

  Object.assign(audio.context, {
    state: 'running',
    baseLatency: 0,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    close: async () => {
      closes += 1
      audio.context.state = 'closed'
    },
    createBuffer: (_channels: number, length: number) => ({ getChannelData: () => new Float32Array(length) }),
    createBufferSource: () => {
      const click = { startsAt: 0 }

      return Object.assign(createSource(), {
        buffer: null,
        onended: null,
        start: (when = 0) => {
          click.startsAt = when
          clicks.add(click)
        },
        stop: () => { clicks.delete(click) },
      })
    },
  })
  const original = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext')
  Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: class { constructor() { return audio.context } } })
  const engine = new AudioEngine()
  engine.ensureAudio()
  const mixer = engine['mixer']
  const masterGain = engine['masterGain']

  if (!masterGain) throw new Error('No master input.')

  return {
    audio,
    engine,
    mixer,
    masterGain,
    clicks: () => Array.from(clicks, ({ startsAt }) => startsAt),
    closes: () => closes,
    monitor: (trackId: string, source = audio.context.createGain()): (() => void) => mixer.connectRecordingMonitor(trackId, source),
    close: () => {
      engine.close()
      audio.restore()

      if (original) Object.defineProperty(globalThis, 'AudioContext', original)
      else Reflect.deleteProperty(globalThis, 'AudioContext')
    },
  }
}
