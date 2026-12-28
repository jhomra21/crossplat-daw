import type { AudioEffectRuntimeInstance } from './effects/runtime-instance'
import { afterEach, describe, expect, test } from 'bun:test'
import { createEngineTestAudio } from '../test-support/engine-test-audio'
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

// A chain can fail to be in place in these ways: its module is still loading (cold) or its nodes are not yet made (warm);
// its install fails; a newer chain, a stop, a restart or the project closing overtakes it. In none of them may the sound
// pass around it, and in none may it stay silent for good.
describe('sound waits for the configured chain', () => {
  const monitored = () => {
    const created = createEngineTestAudio()
    cleanups.push(created.close)
    const { audio, engine } = created
    const source = audio.context.createGain()
    engine.updateTrackGains([
      track('t', { outputTargetId: 'group', sends: [{ targetId: 'return', amount: 0.5 }] }),
      track('group', { channelRole: 'group' }),
      track('return', { channelRole: 'return' }),
    ])

    return {
      ...created,
      source,
      start: () => created.monitor('t', source),
      routes: () => audio.routes(source, audio.context.destination).toSorted(),
      configure: (place: 'track' | 'group' | 'return' | 'master', chain: AudioEffectRuntimeInstance[]) => (
        place === 'master' ? engine.setMasterFxInstances(chain) : engine.setTrackFxInstances(place === 'track' ? 't' : place, chain)
      ),
    }
  }

  // The dry route through the group, and the send route through the return.
  const places = [
    ['track', [], [['gate']]],
    ['group', [[]], [[], ['gate']]],
    ['return', [[]], [[], ['gate']]],
    ['master', [], [['gate']]],
  ] as const

  for (const [place, before, after] of places) {
    test(`a chain on the ${place} is passed or nothing is, from a cold and from a warm start`, async () => {
      const { audio, configure, routes, start } = monitored()
      await configure(place, [gate])
      const loadModules = audio.holdModuleLoads()
      const stop = start()
      expect(routes()).toEqual(before.map((route) => [...route]))
      await loadModules()
      expect(routes()).toEqual(after.map((route) => [...route]))

      stop()
      audio.advanceTo(100)
      audio.advanceTo(200)
      start()
      expect(routes()).toEqual(before.map((route) => [...route]))
      await Bun.sleep(0)
      expect(routes()).toEqual(after.map((route) => [...route]))
    })

    test(`a chain on the ${place} that cannot be installed is reported and then left out`, async () => {
      const { audio, configure, engine, routes, start } = monitored()
      await configure(place, [gate])
      audio.failNextModuleLoad()
      start()
      expect(routes()).toEqual(before.map((route) => [...route]))
      await Bun.sleep(0)
      expect(engine.getRuntimeSnapshot().workletFaultCount).toBe(1)
      expect(routes()).toEqual([[]])
    })

    test(`a newer chain on the ${place} is the only one the sound ever passes`, async () => {
      const { audio, configure, routes, start } = monitored()
      await configure(place, [gate])
      const loadModules = audio.holdModuleLoads()
      start()
      void configure(place, [saturator])
      expect(routes()).toEqual(before.map((route) => [...route]))
      await loadModules()
      expect(routes()).toEqual(after.map((route) => route.map(() => 'saturator')))
    })

    test(`clearing the chain on the ${place} while it installs lets the sound through`, async () => {
      const { audio, configure, routes, start } = monitored()
      await configure(place, [gate])
      const loadModules = audio.holdModuleLoads()
      start()
      await configure(place, [])
      expect(routes()).toEqual([[]])
      await loadModules()
      expect(routes()).toEqual([[]])
    })

    test(`stopping, or closing the project, while the chain on the ${place} installs leaves nothing behind`, async () => {
      for (const end of ['stop', 'close'] as const) {
        const { audio, configure, engine, routes, start } = monitored()
        await configure(place, [gate])
        const loadModules = audio.holdModuleLoads()
        const stop = start()

        if (end === 'close') engine.close()
        stop()
        await loadModules()
        audio.advanceTo(100)
        audio.advanceTo(200)
        expect(routes()).toEqual([])
        expect(audio.connections()).toEqual([])
        expect(audio.liveWorkletCount()).toBe(0)
      }
    })
  }

  test('without chains the sound passes at once', () => {
    const { routes, start } = monitored()
    start()
    expect(routes()).toEqual([[]])
  })

  test('a monitor restarted while its chain installs still waits for it', async () => {
    const { audio, configure, routes, start } = monitored()
    await configure('track', [gate])
    const loadModules = audio.holdModuleLoads()
    start()()
    start()
    expect(routes()).toEqual([])
    await loadModules()
    expect(routes()).toEqual([['gate']])
  })

  test('when a newer chain fails while an older one installs, the sound passes and the older one stays out', async () => {
    const { audio, configure, engine, routes, start } = monitored()
    await configure('track', [gate])
    const loadModules = audio.holdModuleLoads()
    start()
    const overLimit = Array.from({ length: 200 }, (_, index) => staticGateInstance(-40, 4, `gate-${index}`))
    await configure('track', overLimit).catch(() => undefined)
    expect(engine.getRuntimeSnapshot().workletFaultCount).toBe(1)
    expect(routes()).toEqual([[]])
    await loadModules()
    expect(routes()).toEqual([[]])
  })

  test('an older chain that fails after a newer one was asked for does not open the path', async () => {
    const { audio, configure, routes, start } = monitored()
    await configure('track', [gate])
    const loadModules = audio.holdModuleLoads()
    start()
    audio.failNextConstruction()
    void configure('track', [saturator])
    expect(routes()).toEqual([])
    await loadModules()
    expect(routes()).toEqual([['saturator']])
  })

  test('two effects are both in place before anything passes', async () => {
    const { audio, configure, routes, start } = monitored()
    await configure('track', [saturator, gate])
    const loadModules = audio.holdModuleLoads()
    start()
    expect(routes()).toEqual([])
    await loadModules()
    expect(routes()).toEqual([['saturator', 'gate']])
  })
})

describe('the metronome waits for the master chain', () => {
  // 120 BPM: a beat every half second.
  const playing = async (chain: AudioEffectRuntimeInstance[]) => {
    const created = createEngineTestAudio()
    cleanups.push(created.close)
    await created.engine.setMasterFxInstances(chain)
    created.engine.onTransportStart(0)

    return created
  }

  test('a beat before the chain is ready is skipped, and the next one is played on time', async () => {
    const { audio, clicks, engine } = await playing([gate])
    const loadModules = audio.holdModuleLoads()
    audio.context.currentTime = 0.4
    engine.setMetronomeEnabled(true)
    expect(clicks()).toEqual([])
    audio.context.currentTime = 0.8
    await loadModules()
    expect(clicks()).toEqual([1])
  })

  test('a beat that falls while the path fades in is skipped rather than cut', async () => {
    const { audio, clicks, engine } = await playing([gate])
    const loadModules = audio.holdModuleLoads()
    engine.setMetronomeEnabled(true)
    audio.context.currentTime = 0.999
    await loadModules()
    expect(clicks()).toEqual([])
    audio.context.currentTime = 1.4
    await Bun.sleep(80)
    expect(clicks()).toEqual([1.5])
  })

  test('switched off, or the project closed, while the chain installs, it never clicks', async () => {
    for (const end of ['off', 'close'] as const) {
      const { audio, clicks, engine } = await playing([gate])
      const loadModules = audio.holdModuleLoads()
      audio.context.currentTime = 0.4
      engine.setMetronomeEnabled(true)

      if (end === 'off') engine.setMetronomeEnabled(false)
      else engine.close()
      await loadModules()
      expect(clicks()).toEqual([])
    }
  })

  test('without a chain, or after one that failed, it clicks on the next beat', async () => {
    for (const chain of [[], [gate]]) {
      const { audio, clicks, engine } = await playing(chain)
      audio.context.currentTime = 0.4

      if (chain.length > 0) audio.failNextModuleLoad()
      engine.setMetronomeEnabled(true)
      await Bun.sleep(0)
      expect(clicks()).toEqual([0.5])
    }
  })

  test('its first beat is played when Play starts a context that was still suspended', async () => {
    const created = createEngineTestAudio()
    cleanups.push(created.close)
    const { audio, clicks, engine } = created
    audio.context.state = 'suspended'
    await engine.setMasterFxInstances([gate])
    engine.setMetronomeEnabled(true)
    await Bun.sleep(0)
    audio.context.state = 'running'
    engine.onTransportStart(0)
    expect(clicks()).toEqual([0])
  })
})
