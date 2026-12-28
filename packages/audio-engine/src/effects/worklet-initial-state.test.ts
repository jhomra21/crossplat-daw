import { AUDIO_EFFECT_CONTRACTS } from '@daw-browser/shared'
import { afterEach, expect, test } from 'bun:test'
import { evaluateAsset } from '../../test-support/worklet-evaluate'
import { createCompressorNodeChain, createDelayNodeChain, createReverbNodeChain, createSaturatorNodeChain } from './chain'
import { createStaticWorkletNodeChain, type StaticWorkletKind } from './static-worklet-chain'

// The first quantum a processor renders must already hold the configured state: a message posted to its port can arrive
// later. The real processors run here, constructed with what the runtime gives the node and with no message delivered.

const restores: Array<() => void> = []

afterEach(() => {
  for (const restore of restores.splice(0)) restore()
})

const FRAMES = 128

const firstQuantumOf = async <Chain,>(build: (ctx: BaseAudioContext) => Promise<Chain>) => {
  const modules: string[] = []
  const nodes: Array<{ name: string; options: AudioWorkletNodeOptions }> = []
  const original = Object.getOwnPropertyDescriptor(globalThis, 'AudioWorkletNode')

  class CapturingNode {
    readonly parameters = new Map()
    readonly port = { postMessage: () => {}, close: () => {}, onmessage: null }
    connect = () => {}
    disconnect = () => {}
    constructor(_context: BaseAudioContext, name: string, options: AudioWorkletNodeOptions) {
      nodes.push({ name, options })
    }
  }

  Object.defineProperty(globalThis, 'AudioWorkletNode', { configurable: true, value: CapturingNode })
  restores.push(() => {
    if (original) Object.defineProperty(globalThis, 'AudioWorkletNode', original)
    else Reflect.deleteProperty(globalThis, 'AudioWorkletNode')
  })
  const node = () => ({ connect: () => {}, disconnect: () => {}, gain: { value: 1 } })

  await build(Object.assign(Object.create(null), {
    currentTime: 0,
    sampleRate: 48_000,
    createGain: node,
    audioWorklet: { addModule: async (url: string) => { modules.push(url) } },
  }))
  const [created] = nodes

  if (!created || !modules[0]) throw new Error('No worklet node was built.')
  const { registered } = await evaluateAsset(modules[0].replace(/^\//, ''))
  const Processor = registered.get(created.name)

  if (!Processor) throw new Error('Processor was not registered.')
  const processor = new Processor({ processorOptions: { ...created.options.processorOptions } })
  const given = created.options.parameterData ?? {}

  const parameters = Object.fromEntries((Processor.parameterDescriptors ?? []).map(({ name, defaultValue }) => (
    [name, Float32Array.of(given[name] ?? defaultValue)]
  )))

  // A full-scale tone at an eighth of the sample rate: loud enough for every threshold, with no sample near zero.
  const input = Float32Array.from({ length: FRAMES }, (_, frame) => Math.sin(Math.PI * (frame + 0.5) / 4))
  const output = [new Float32Array(FRAMES), new Float32Array(FRAMES)]
  processor.process([[input, input]], [output], parameters)

  return { input, output: output[0] ?? new Float32Array(), parameters: given }
}

const staticEffect = (kind: StaticWorkletKind, state: Record<string, number | string | boolean>) => (ctx: BaseAudioContext) => {
  const defaults = AUDIO_EFFECT_CONTRACTS[kind].createDefaultParams()

  return createStaticWorkletNodeChain(ctx, kind, { ...defaults, state: { ...defaults.state, ...state } })
}

const peak = (samples: Float32Array) => samples.reduce((highest, sample) => Math.max(highest, Math.abs(sample)), 0)

test('a muted utility is silent from its first sample', async () => {
  const { output } = await firstQuantumOf(staticEffect('utility', { enabled: true, mute: true }))
  expect(peak(output)).toBe(0)
})

test('a utility holds its gain from its first sample', async () => {
  const { output } = await firstQuantumOf(staticEffect('utility', { enabled: true, gainDb: -36, dcBlock: false }))
  expect(peak(output)).toBeLessThan(0.02)
  expect(peak(output)).toBeGreaterThan(0.01)
})

test('a compressor holds its output gain from its first sample', async () => {
  const defaults = AUDIO_EFFECT_CONTRACTS.compressor.createDefaultParams()

  const { output } = await firstQuantumOf((ctx) => createCompressorNodeChain(ctx, {
    ...defaults, enabled: true, thresholdDb: 0, ratio: 1, lookaheadMs: 0, autoMakeup: false, makeupDb: 0, outputDb: -24, dryWet: 1,
  }))

  expect(peak(output)).toBeLessThan(0.07)
  expect(peak(output)).toBeGreaterThan(0.05)
})

test('a delay with no dry sound is silent until its first echo', async () => {
  const defaults = AUDIO_EFFECT_CONTRACTS.delay.createDefaultParams()
  const { output } = await firstQuantumOf((ctx) => createDelayNodeChain(ctx, { ...defaults, enabled: true, dryWet: 1 }, 120))
  expect(peak(output)).toBe(0)
})

test('a synced delay knows the project tempo from its first sample', async () => {
  const defaults = AUDIO_EFFECT_CONTRACTS.delay.createDefaultParams()

  // The processor takes any tempo: at this one a 1/32 is 1 ms, 48 frames, so the echo lands inside the first quantum.
  const { input, output } = await firstQuantumOf((ctx) => createDelayNodeChain(ctx, {
    ...defaults, enabled: true, dryWet: 1, link: true, syncLeft: true, divisionLeft: '1/32', offsetLeftPercent: 0, filterEnabled: false, pingPong: false,
  }, 7_500))

  expect(peak(output.slice(0, 40))).toBe(0)
  expect(output[60]).toBeCloseTo(input[12] ?? NaN, 2)
})

test('a disabled effect passes its input unchanged from its first sample', async () => {
  const build = {
    utility: staticEffect('utility', { enabled: false, gainDb: -36 }),
    lofi: staticEffect('lofi', { enabled: false, bitDepth: 2 }),
    tremolo: staticEffect('tremolo', { enabled: false, depth: 1 }),
    autofilter: staticEffect('autofilter', { enabled: false, hiQuality: false, frequencyHz: 40 }),
    gate: staticEffect('gate', { enabled: false, lookaheadMs: 0, thresholdDb: 0 }),
    delay: (ctx: BaseAudioContext) => createDelayNodeChain(ctx, { ...AUDIO_EFFECT_CONTRACTS.delay.createDefaultParams(), enabled: false, dryWet: 1 }, 120),
  }

  for (const [name, effect] of Object.entries(build)) {
    const { input, output } = await firstQuantumOf(effect)
    expect({ name, output: [...output] }).toEqual({ name, output: [...input] })
  }
})

const latentBypass = {
  limiter: staticEffect('limiter', { enabled: false, lookaheadMs: 1.5, gainDb: 24 }),
  saturator: (ctx: BaseAudioContext) => createSaturatorNodeChain(ctx, {
    ...AUDIO_EFFECT_CONTRACTS.saturator.createDefaultParams(), enabled: false, driveDb: 36, hiQuality: true,
  }),
}

test('a disabled effect with latency passes its input late, never processed', async () => {
  for (const [name, effect] of Object.entries(latentBypass)) {
    const { input, output } = await firstQuantumOf(effect)
    const latency = output.findIndex((sample) => sample !== 0)
    expect({ name, late: latency > 0 }).toEqual({ name, late: true })
    expect({ name, output: output.slice(latency) }).toEqual({ name, output: input.slice(0, FRAMES - latency) })
  }
})

test('every other kind starts from its configured parameters', async () => {
  const saturator = await firstQuantumOf((ctx) => createSaturatorNodeChain(ctx, {
    ...AUDIO_EFFECT_CONTRACTS.saturator.createDefaultParams(), enabled: true, driveDb: 17,
  }))

  expect(saturator.parameters['saturator.driveDb']).toBe(17)

  const reverb = await firstQuantumOf((ctx) => createReverbNodeChain(ctx, {
    ...AUDIO_EFFECT_CONTRACTS.reverb.createDefaultParams(), enabled: true, wet: 1, preDelayMs: 200,
  }))

  expect(reverb.parameters['reverb.wet']).toBe(1)
  expect(peak(reverb.output)).toBe(0)

  const kinds: StaticWorkletKind[] = ['chorus', 'flanger', 'phaser', 'autopan', 'ensemble', 'spectral']

  for (const kind of kinds) {
    const { parameters } = await firstQuantumOf(staticEffect(kind, { mix: 0.37 }))

    if (kind !== 'autopan') expect({ kind, mix: parameters[`${kind}.mix`] }).toEqual({ kind, mix: 0.37 })
    else expect(Object.keys(parameters).length).toBeGreaterThan(0)
  }
})
