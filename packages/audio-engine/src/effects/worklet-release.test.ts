import { afterEach, expect, test } from 'bun:test'
import {
  compressorInstance, createFxTransitionHarness, delayInstance, reverbInstance, saturatorInstance, staticGateInstance,
} from '../../test-support/fx-runtime-test-audio'

// Chromium keeps a worklet node, its processor and its context until the processor is told to end.

const closes: Array<() => void> = []

afterEach(() => {
  for (const close of closes.splice(0)) close()
})

const harness = () => {
  const created = createFxTransitionHarness('track')
  closes.push(created.close)

  return created
}

const effects = [
  ['compressor', compressorInstance(-18)],
  ['reverb', reverbInstance(true, 0.3)],
  ['saturator', saturatorInstance(6)],
  ['delay', delayInstance(100, 0.2)],
  ['gate', staticGateInstance(-40, 4)],
] as const

for (const [name, instance] of effects) {
  test(`removing a ${name} tells its processor to end`, async () => {
    const { audio, set, timers } = harness()
    await set([instance])
    timers.run()
    await set([])
    timers.run()

    expect(audio.workletNode(0)?.posted.at(-1)?.type).toBe('release')
    expect(audio.liveWorkletCount()).toBe(0)
  })

  test(`a ${name} whose first message fails is released, and the request fails`, async () => {
    const { audio, set } = harness()

    if (name === 'compressor') audio.failNextParamsPost()
    else audio.failNextConfigurePost()

    expect((await Promise.allSettled([set([instance])]))[0]?.status).toBe('rejected')
    expect(audio.workletNode(0)?.posted.at(-1)?.type).toBe('release')
    expect(audio.liveWorkletCount()).toBe(0)
  })
}

for (const owner of ['track', 'master'] as const) {
  for (const [name, on, off] of [
    ['compressor', compressorInstance(-18), compressorInstance(-18, 'compressor-1', false)],
    ['reverb', reverbInstance(true, 0.3), reverbInstance(false, 0.3)],
  ] as const) {
    test(`a ${name} turned off on the ${owner} sounds until the routing has faded out`, async () => {
      const created = createFxTransitionHarness(owner)
      closes.push(created.close)
      const { audio, set, timers, track } = created
      const source = audio.context.createGain()

      if (owner === 'track') track.connectRecordingMonitor('t', source)
      else source.connect(audio.masterInput)
      const routes = () => audio.routes(source, owner === 'track' ? audio.masterInput : audio.context.destination)

      await set([on])
      timers.run()
      expect(routes()).toEqual([[name]])

      await set([off])
      expect(audio.liveWorkletCount()).toBe(1)
      // The fade-out is scheduled on the audio clock; the fake holds its end value, so look at the wiring behind it.
      expect(audio.connections().some((edge) => edge.source === audio.workletNode(0))).toBe(true)
      timers.run()
      expect(routes()).toEqual([[]])
      expect(audio.liveWorkletCount()).toBe(0)
    })
  }
}
