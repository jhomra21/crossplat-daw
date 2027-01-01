// The v1 effect worklets still carry the armed track's input monitoring (live-mixer-runtime connectRecordingMonitor), so they get the same
// DSP checks as the core's harness (native/audio-core/tests/dsp_harness_*.cpp), with the same gates where the two compute alike.
import { describe, expect, test } from 'bun:test'
import { evaluateAsset, type EvaluatedProcessor, type ProcessorConstructor } from '../test-support/worklet-evaluate'
import { autoFilterWorklet, compressorWorklet, delayWorklet, gateWorklet, limiterWorklet, loFiWorklet, modulationWorklet, reverbWorklet, saturatorWorklet, spectralWorklet, utilityWorklet } from './worklet-manifest'

const RATE = 48_000
const BLOCK = 128

type Parameters = Record<string, number | Float32Array>

const sine = (hz: number, amplitude: number, frames: number) =>
  Float32Array.from({ length: frames }, (_, n) => amplitude * Math.sin(2 * Math.PI * hz * n / RATE))

const create = async (modulePath: string, processorName: string, processorKind?: string) => {
  const evaluated = await evaluateAsset(modulePath)
  const Processor: ProcessorConstructor | undefined = evaluated.registered.get(processorName)

  if (!Processor) throw new Error(`${processorName} was not registered.`)
  const processor = new Processor(processorKind ? { processorOptions: { processorKind } } : undefined)

  return { processor, Processor }
}

type State = { [key: string]: boolean | number | string | State }

const configure = (processor: EvaluatedProcessor, revision: number, state: State) => {
  processor.port.onmessage?.({ data: { type: 'configure', version: 1, revision, state } })
}

// Runs the input through the processor in 128-frame blocks; a number parameter holds for the whole run, an array is read per frame.
const render = (
  { processor, Processor }: { processor: EvaluatedProcessor; Processor: ProcessorConstructor },
  input: Float32Array,
  parameters: Parameters,
  between?: (start: number) => void,
) => {
  const output = new Float32Array(input.length)
  const defaults = Object.fromEntries((Processor.parameterDescriptors ?? []).map(({ name, defaultValue }) => [name, defaultValue]))

  for (let start = 0; start < input.length; start += BLOCK) {
    between?.(start)
    const length = Math.min(BLOCK, input.length - start)
    const left = input.slice(start, start + length)
    const out = [new Float32Array(length), new Float32Array(length)]

    const blockParameters = Object.fromEntries(Object.entries({ ...defaults, ...parameters }).map(([name, value]) =>
      [name, value instanceof Float32Array ? value.subarray(start, start + length) : Float32Array.of(value)]))

    processor.process([[left, left]], [out], blockParameters)
    output.set(out[0], start)
  }

  return output
}

const fft = (real: Float64Array, imaginary: Float64Array) => {
  const size = real.length

  for (let index = 1, other = 0; index < size; index += 1) {
    let bit = size >> 1

    for (; other & bit; bit >>= 1) other ^= bit
    other ^= bit

    if (index < other) {
      ;[real[index], real[other]] = [real[other], real[index]]
      ;[imaginary[index], imaginary[other]] = [imaginary[other], imaginary[index]]
    }
  }

  for (let length = 2; length <= size; length <<= 1) {
    const angle = -2 * Math.PI / length

    for (let start = 0; start < size; start += length) {
      for (let k = 0; k < length / 2; k += 1) {
        const cosine = Math.cos(angle * k)
        const sinus = Math.sin(angle * k)
        const a = start + k
        const b = a + length / 2
        const tr = real[b] * cosine - imaginary[b] * sinus
        const ti = real[b] * sinus + imaginary[b] * cosine

        real[b] = real[a] - tr
        imaginary[b] = imaginary[a] - ti
        real[a] += tr
        imaginary[a] += ti
      }
    }
  }
}

const dB = (value: number) => 20 * Math.log10(Math.max(value, 1e-12))

const ALIAS_WARMUP = 8192
const ALIAS_FFT = 16384
const ALIAS_HZ = 15_000

// The largest bin of a 15 kHz tone's spectrum other than the tone (coherent: bin 5120): every harmonic past it is past Nyquist, so it is all alias.
const aliasDbfs = (output: Float32Array) => {
  const real = new Float64Array(ALIAS_FFT)
  const imaginary = new Float64Array(ALIAS_FFT)
  let windowSum = 0

  for (let n = 0; n < ALIAS_FFT; n += 1) {
    const phase = 2 * Math.PI * n / ALIAS_FFT
    const window = 0.35875 - 0.48829 * Math.cos(phase) + 0.14128 * Math.cos(2 * phase) - 0.01168 * Math.cos(3 * phase)

    windowSum += window
    real[n] = window * output[ALIAS_WARMUP + n]
  }

  fft(real, imaginary)
  const centre = ALIAS_HZ * ALIAS_FFT / RATE
  let largest = 0

  for (let bin = 1; bin < ALIAS_FFT / 2; bin += 1) {
    if (Math.abs(bin - centre) <= 8) continue
    largest = Math.max(largest, Math.hypot(real[bin], imaginary[bin]))
  }

  return dB(2 * largest / windowSum)
}

const aliasInput = () => sine(ALIAS_HZ, 0.5, ALIAS_WARMUP + ALIAS_FFT)

const largestStep = (signal: Float32Array, from: number, to: number) => {
  let largest = 0

  for (let n = from; n < to; n += 1) largest = Math.max(largest, Math.abs(signal[n + 1] - signal[n]))

  return largest
}

describe('v1 saturator worklet', () => {
  test('a bypassed Saturator passes the input delayed by its latency', async () => {
    const rig = await create(saturatorWorklet.modulePath, saturatorWorklet.processorName)
    configure(rig.processor, 1, { enabled: false, curve: 'soft', hiQuality: true })
    const input = sine(1000, 0.5, 4800)
    const output = render(rig, input, {})
    let worst = 0

    // The bypass fades in over 10 ms; after it the output is the input from STAGE_LATENCY_FRAMES (3) frames ago.
    for (let n = 1200; n < input.length; n += 1) worst = Math.max(worst, Math.abs(output[n] - input[n - 3]))
    expect(worst).toBeLessThan(1e-6)
  })

  test('standard quality evaluates the curve directly: alias level at 15 kHz, drive 24 dB, stays at its -8.6 dBFS (Hi-Quality alone reduces it)', async () => {
    const rig = await create(saturatorWorklet.modulePath, saturatorWorklet.processorName)
    configure(rig.processor, 1, { enabled: true, curve: 'soft', hiQuality: false })

    expect(aliasDbfs(render(rig, aliasInput(), { 'saturator.driveDb': 24 }))).toBeGreaterThan(-9.6)
  })

  // Only the curve's own parts start afresh with a new curve: the droop filters after them never stop, so they carry their level across the
  // change. The output for a constant 0.25 from the change on; native/audio-core/tests/saturator_test.cpp holds the same values.
  test('a curve change keeps the droop filters running', async () => {
    const expected = [-0.0546317, 0.0118123, -0.0213785, -0.0247366, 0.0369122, 0.2221566, 0.4338302, 0.5464099, 0.4240947, 0.3815365, 0.5088735, 0.4088114]
    const change = 38 * BLOCK
    const rig = await create(saturatorWorklet.modulePath, saturatorWorklet.processorName)
    configure(rig.processor, 1, { enabled: true, curve: 'soft', postClip: 'soft' })

    const output = render(rig, new Float32Array(change + BLOCK).fill(0.25), {}, (start) => {
      if (start === change) configure(rig.processor, 2, { enabled: true, curve: 'warp', postClip: 'soft' })
    })

    expect(expected.reduce((worst, value, n) => Math.max(worst, Math.abs(output[change + n] - value)), 0)).toBeLessThan(1e-6)
  })
})

describe('v1 delay worklet', () => {
  // The RBJ band-pass (constant 0 dB peak) the filter is designed to match, as the magnitude of its transfer function.
  const rbjMagnitude = (centreHz: number, octaves: number, hz: number) => {
    const omega = 2 * Math.PI * centreHz / RATE
    const alpha = Math.sin(omega) * Math.sinh(0.5 * Math.log(2) * octaves * omega / Math.sin(omega))
    const w = 2 * Math.PI * hz / RATE
    const numerator = Math.hypot(alpha * (1 - Math.cos(2 * w)), alpha * Math.sin(2 * w))
    const denominator = Math.hypot(1 + alpha - 2 * Math.cos(omega) * Math.cos(w) + (1 - alpha) * Math.cos(2 * w), 2 * Math.cos(omega) * Math.sin(w) - (1 - alpha) * Math.sin(2 * w))

    return numerator / denominator
  }

  test('the feedback band-pass keeps the RBJ response at static settings (within 0.5 dB)', async () => {
    let worst = 0

    for (const { centre, octaves } of [{ centre: 1000, octaves: 0.5 }, { centre: 3000, octaves: 1 }, { centre: 800, octaves: 3 }]) {
      for (const ratio of [0.5, 0.8, 1, 1.25, 2]) {
        const hz = Math.round(centre * ratio / 10) * 10
        const rig = await create(delayWorklet.modulePath, delayWorklet.processorName)
        configure(rig.processor, 1, { enabled: true, syncLeft: false, syncRight: false, filterEnabled: true })
        const input = sine(hz, 0.25, 9600)

        const output = render(rig, input, {
          'delay.timeMs': 1, 'delay.timeRightMs': 1, 'delay.feedback': 0, 'delay.dryWet': 1, 'delay.filterHz': centre, 'delay.filterWidth': octaves,
        })

        let sine0 = 0
        let cosine0 = 0

        for (let n = 4800; n < 9600; n += 1) {
          sine0 += output[n] * Math.sin(2 * Math.PI * hz * n / RATE)
          cosine0 += output[n] * Math.cos(2 * Math.PI * hz * n / RATE)
        }

        const measured = dB(2 * Math.hypot(sine0, cosine0) / 4800 / 0.25)
        worst = Math.max(worst, Math.abs(measured - dB(rbjMagnitude(centre, octaves, hz))))
      }
    }

    expect(worst).toBeLessThan(0.5)
  })

  test('a second after its width moved, the feedback band-pass is the one a delay made with that width has', async () => {
    const input = Float32Array.from({ length: 2 * RATE }, (_, n) => n < RATE ? 0 : 0.25 * Math.sin(n * n))

    const outputs = await Promise.all([5, 6].map(async (before) => {
      const rig = await create(delayWorklet.modulePath, delayWorklet.processorName)
      configure(rig.processor, 1, { enabled: true, syncLeft: false, syncRight: false, filterEnabled: true })

      return render(rig, input, {
        'delay.timeMs': 5, 'delay.timeRightMs': 5, 'delay.feedback': 0.5, 'delay.dryWet': 1, 'delay.filterHz': 1000,
        'delay.filterWidth': Float32Array.from({ length: input.length }, (_, n) => n < 4800 ? before : 6),
      })
    }))

    expect(outputs[0].every((sample, n) => Math.abs(sample - outputs[1][n]) < 1e-6)).toBe(true)
  })

  test('sweeping Filter Hz at feedback 0.8 leaves nothing above 4 kHz (it was -91 dBFS, the gate is -100)', async () => {
    const frames = 96_000
    const rig = await create(delayWorklet.modulePath, delayWorklet.processorName)
    configure(rig.processor, 1, { enabled: true, syncLeft: false, syncRight: false, filterEnabled: true })
    const filterHz = Float32Array.from({ length: frames }, (_, n) => 200 * 40 ** (0.5 + 0.5 * Math.sin(2 * Math.PI * 7 * n / RATE)))

    const output = render(rig, sine(800, 0.06, frames), {
      'delay.timeMs': 5, 'delay.timeRightMs': 5, 'delay.feedback': 0.8, 'delay.dryWet': 1, 'delay.filterHz': filterHz, 'delay.filterWidth': 2,
    })

    // Four cascaded RBJ high-passes at 4 kHz: what the sweep makes of the loop above the tone's own leak.
    const w = 2 * Math.PI * 4000 / RATE
    const alpha = Math.sin(w) / (2 * Math.SQRT1_2)
    const a0 = 1 + alpha
    const b0 = 0.5 * (1 + Math.cos(w)) / a0
    const b1 = -(1 + Math.cos(w)) / a0
    const a1 = -2 * Math.cos(w) / a0
    const a2 = (1 - alpha) / a0
    const high = Float64Array.from(output)

    for (let pass = 0; pass < 4; pass += 1) {
      let x1 = 0
      let x2 = 0
      let y1 = 0
      let y2 = 0

      for (let n = 0; n < frames; n += 1) {
        const x = high[n]
        const y = b0 * x + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2

        x2 = x1; x1 = x; y2 = y1; y1 = y
        high[n] = y
      }
    }

    let loudest = 0
    let residual = 0

    for (let n = 4800; n < frames; n += 1) {
      loudest = Math.max(loudest, Math.abs(output[n]))
      residual = Math.max(residual, Math.abs(high[n]))
    }

    expect(loudest).toBeLessThan(1)
    expect(dB(residual)).toBeLessThanOrEqual(-100)
  })
})

describe('v1 limiter worklet', () => {
  test('a lookahead change crossfades instead of dropping the audio', async () => {
    const rig = await create(limiterWorklet.modulePath, limiterWorklet.processorName)
    configure(rig.processor, 1, { enabled: true, lookaheadMs: 1.5 })
    const frames = 24_000
    // Off a zero crossing of the tone, where an abrupt end of the audio steps by most of its level.
    const change = 9728
    const input = sine(1000, 0.5, frames)

    const output = render(rig, input, {}, (start) => {
      if (start === change) configure(rig.processor, 2, { enabled: true, lookaheadMs: 6 })
    })

    const tone = largestStep(output, 4000, change - 100)

    // The tone's own step is 0.0654; the crossfade of 1.5 ms and 6 ms (4.5 cycles apart) may add the fade's own slope, not a gap.
    expect(largestStep(output, change - 2, change + 1500)).toBeLessThanOrEqual(1.25 * tone)
    // Settled, the output is the input delayed by the new lookahead (6 ms = 288 frames).
    let worst = 0

    for (let n = change + 1500; n < frames; n += 1) worst = Math.max(worst, Math.abs(output[n] - input[n - 288]))
    expect(worst).toBeLessThan(1e-4)
  })
})

describe('v1 autofilter worklet', () => {
  test('standard quality drive evaluates tanh directly: alias level at 15 kHz, drive 24 dB, stays at its -32.6 dBFS', async () => {
    const rig = await create(autoFilterWorklet.modulePath, autoFilterWorklet.processorName)
    configure(rig.processor, 1, { enabled: true, hiQuality: false })

    expect(aliasDbfs(render(rig, aliasInput(), { 'autofilter.frequencyHz': 20_000, 'autofilter.driveDb': 24 }))).toBeGreaterThan(-33.6)
  })

  test('linked in the middle of a held attack and unlinked long after, both channels still filter one signal alike', async () => {
    const rig = await create(autoFilterWorklet.modulePath, autoFilterWorklet.processorName)
    const defaults = Object.fromEntries((rig.Processor.parameterDescriptors ?? []).map(({ name, defaultValue }) => [name, Float32Array.of(defaultValue)]))
    const parameters = { ...defaults, 'autofilter.envelope.amountOctaves': Float32Array.of(3), 'autofilter.envelope.attackMs': Float32Array.of(500) }
    let revision = 0
    let apart = 0

    const run = (link: boolean, blocks: number, amplitude: number) => {
      configure(rig.processor, ++revision, { enabled: true, envelope: { hold: true, link } })

      for (let block = 0; block < blocks; block += 1) {
        const input = sine(1000, amplitude, BLOCK)
        const [left, right] = [new Float32Array(BLOCK), new Float32Array(BLOCK)]
        rig.processor.process([[input, input]], [[left, right]], parameters)

        if (!link) for (let n = 0; n < BLOCK; n += 1) apart = Math.max(apart, Math.abs(left[n] - right[n]))
      }
    }

    run(false, 20, 0.5)
    run(true, 3000, 0)
    run(false, 40, 0.001)
    expect(apart).toBe(0)
  })
})

describe('v1 reverb worklet', () => {
  test('Reflect back up from 0 brings no old sound with it and does not click', async () => {
    const rig = await create(reverbWorklet.modulePath, reverbWorklet.processorName)
    configure(rig.processor, 1, { enabled: true })
    // Starts at its peak, where an abrupt start steps furthest; every run holds whole cycles.
    const tone = sine(100, 0.5, RATE / 2 + 120).subarray(120)
    const alone = { 'reverb.wet': 1, 'reverb.diffuse': 0, 'reverb.decaySec': 0.2 }
    render(rig, tone, { ...alone, 'reverb.reflections': 1 })
    render(rig, tone, { ...alone, 'reverb.reflections': 0 })
    render(rig, new Float32Array(RATE), { ...alone, 'reverb.reflections': 0 })
    const silence = render(rig, new Float32Array(RATE / 2), { ...alone, 'reverb.reflections': 1 })
    expect(silence.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0)).toBeLessThan(1e-9)

    render(rig, tone, { ...alone, 'reverb.reflections': 0 })
    const rising = render(rig, tone, { ...alone, 'reverb.reflections': 1 })
    expect(largestStep(rising, 0, rising.length - 1)).toBeLessThan(0.5 * largestStep(tone, 0, tone.length - 1))
  })
})

describe('v1 phaser worklet', () => {
  test('stages that went off while sound played hold nothing when they come back on', async () => {
    const rig = await create(modulationWorklet.modulePath, modulationWorklet.processorName, 'phaser')
    configure(rig.processor, 1, { enabled: true, stages: 12 })
    render(rig, sine(220, 0.5, RATE / 2 + 57), {})
    configure(rig.processor, 2, { enabled: true, stages: 4 })
    render(rig, new Float32Array(2 * RATE), {})
    configure(rig.processor, 3, { enabled: true, stages: 12 })
    expect(render(rig, new Float32Array(RATE), {}).every((sample) => Math.abs(sample) < 1e-9)).toBe(true)
  })
})

describe('v1 Auto Release', () => {
  // Auto Release goes off in the middle of the work and comes back on after a silence, before a 30 ms burst over a quiet tone.
  const burstAfter = async (modulePath: string, processorName: string, before: number) => {
    const rig = await create(modulePath, processorName)
    let revision = 0

    const autoRelease = (on: boolean) => {
      const state = { enabled: true, autoRelease: on }
      rig.processor.port.onmessage?.({ data: { type: 'params', params: state } })
      configure(rig.processor, ++revision, state)
    }

    const burst = sine(1000, 2, RATE).map((sample, n) => n < 1440 ? sample : 0.01 * sample)
    autoRelease(true)
    render(rig, sine(1000, before, 2 * RATE), {})
    autoRelease(false)
    render(rig, new Float32Array(4 * RATE), {})
    autoRelease(true)

    return render(rig, burst, {})
  }

  for (const { modulePath, processorName } of [compressorWorklet, limiterWorklet]) {
    test(`${processorName} lets a burst go as one that starts there`, async () => {
      const [fresh, used] = await Promise.all([0, 2].map((before) => burstAfter(modulePath, processorName, before)))
      // The Limiter's released gain comes to rest a few float steps under 1.
      expect(fresh.every((sample, n) => Math.abs(sample - used[n]) < 1e-4)).toBe(true)
    })
  }
})

describe('v1 chorus worklet', () => {
  test('vintage saturation evaluates tanh directly: alias level at 15 kHz stays at its -35.2 dBFS', async () => {
    const rig = await create(modulationWorklet.modulePath, modulationWorklet.processorName, 'chorus')
    configure(rig.processor, 1, { enabled: true, mode: 'vintage', depthMs: 0, mix: 1 })

    expect(aliasDbfs(render(rig, aliasInput(), {}))).toBeGreaterThan(-36.2)
  })
})

// The table of native/audio-core/tests/switch_leftovers_test.cpp for these worklets, and its method: a twin hears the same sound and moves
// the same switches, the first one only after the sound has died away, so whatever parts the two is left over from the sound.
describe('v1 switches give back no old sound', () => {
  type Row = { worklet: { modulePath: string; processorName: string }; kind?: string; name: string; state?: State; one: State; other: State; parameters?: Parameters; first?: Parameters }

  const modulation = (kind: string, name: string, one: State, other: State): Row => ({ worklet: modulationWorklet, kind, name, one, other, parameters: { [`${kind}.mix`]: 1, [`${kind}.safeBassHz`]: 200 } })

  const reverb = (name: string, key: string): Row => ({
    worklet: reverbWorklet, name, one: { [key]: true }, other: { [key]: false },
    state: { density: 'mid', lowCutOn: false, highCutOn: false, lowShelfOn: false, highShelfOn: false, chorus: false },
    parameters: { 'reverb.wet': 1, 'reverb.decaySec': 0.3, 'reverb.lowCutHz': 200, 'reverb.highCutHz': 2000, 'reverb.lowShelfHz': 400, 'reverb.highShelfHz': 2000, 'reverb.lowShelfDb': -12, 'reverb.highShelfDb': -12, 'reverb.chorusAmountMs': 2 },
  })

  const saturator = { 'saturator.colorFrequencyHz': 200, 'saturator.colorLowDb': 9, 'saturator.colorHighDb': -9, 'saturator.dryWet': 0.5 }
  const autoFilter = { 'autofilter.frequencyHz': 300, 'autofilter.resonance': 0.6, 'autofilter.driveDb': 6 }
  const gate = { 'gate.thresholdDb': -20, 'gate.sidechain.frequencyHz': 100, 'gate.sidechain.q': 2 }
  const compressor = { thresholdDb: -30, ratio: 8 }
  const compressorFilter = { frequencyHz: 100, q: 2, filterType: 'highpass' }
  const spectral = { 'spectral.gateThresholdDb': -40, 'spectral.binShift': 12, 'spectral.blur': 0.5, 'spectral.harmonicPercussiveBalance': 0.7, 'spectral.noiseReduction': 0.8 }
  const delay = { 'delay.feedback': 0.3, 'delay.dryWet': 1 }
  const lofi = { 'lofi.bitDepth': 24, 'lofi.sampleRateHz': 9000 }

  const rows: Row[] = [
    { worklet: utilityWorklet, name: 'DC', one: { dcBlock: true }, other: { dcBlock: false } },
    { worklet: utilityWorklet, name: 'Bass Mono', one: { bassMono: true }, other: { bassMono: false } },
    { worklet: saturatorWorklet, name: 'Color', one: { color: true }, other: { color: false }, parameters: saturator },
    { worklet: saturatorWorklet, name: 'Hi-Quality', one: { hiQuality: true }, other: { hiQuality: false }, parameters: saturator },
    { worklet: saturatorWorklet, name: 'Post Clip', one: { postClip: 'soft' }, other: { postClip: 'off' }, parameters: saturator },
    { worklet: saturatorWorklet, name: 'Curve', one: { curve: 'warp' }, other: { curve: 'clip' }, parameters: saturator },
    ...['chorus', 'flanger', 'phaser', 'ensemble'].map((kind) => modulation(kind, 'Safe Bass', { safeBass: true }, { safeBass: false })),
    modulation('chorus', 'Vintage', { mode: 'vintage' }, { mode: 'chorus' }),
    modulation('chorus', 'Vibrato', { mode: 'vibrato' }, { mode: 'chorus' }),
    modulation('flanger', 'Through-zero', { mode: 'throughZero' }, { mode: 'flanger' }),
    modulation('phaser', 'Stages', { stages: 12 }, { stages: 4 }),
    { worklet: gateWorklet, name: 'Mode', one: { mode: 'expander' }, other: { mode: 'gate' }, parameters: gate },
    { worklet: gateWorklet, name: 'Detector', one: { detector: 'rms' }, other: { detector: 'peak' }, parameters: gate },
    { worklet: gateWorklet, name: 'Flip', one: { flip: true }, other: { flip: false }, parameters: gate },
    { worklet: gateWorklet, name: 'Sidechain filter', one: { sidechain: { enabled: true, filterType: 'lowpass' } }, other: { sidechain: { enabled: false } }, parameters: gate },
    { worklet: compressorWorklet, name: 'Detector', state: compressor, one: { detectorMode: 'rms' }, other: { detectorMode: 'peak' } },
    { worklet: compressorWorklet, name: 'Expand', state: compressor, one: { dynamicsMode: 'expand' }, other: { dynamicsMode: 'compress' } },
    { worklet: compressorWorklet, name: 'Sidechain filter', state: compressor, one: { sidechain: { ...compressorFilter, enabled: true } }, other: { sidechain: { ...compressorFilter, enabled: false } } },
    { worklet: delayWorklet, name: 'Ping Pong', one: { pingPong: true }, other: { pingPong: false }, parameters: delay },
    { worklet: delayWorklet, name: 'Filter', one: { filterEnabled: true }, other: { filterEnabled: false }, parameters: delay },
    reverb('Lo Cut', 'lowCutOn'),
    reverb('Hi Cut', 'highCutOn'),
    reverb('Low shelf', 'lowShelfOn'),
    reverb('High shelf', 'highShelfOn'),
    reverb('Chorus', 'chorus'),
    reverb('Spin', 'reflectionSpin'),
    ...['gate', 'morph', 'shift-blur', 'hpss'].map((mode): Row => ({ worklet: spectralWorklet, name: `Mode ${mode}`, one: { mode }, other: { mode: mode === 'morph' ? 'hpss' : 'morph' }, parameters: spectral })),
    { worklet: spectralWorklet, name: 'Mode noise-reduce, learned', one: { mode: 'noise-reduce' }, other: { mode: 'morph' }, parameters: spectral, first: { ...spectral, 'spectral.profileLearn': 1 } },
    { worklet: autoFilterWorklet, name: 'Hi-Quality', one: { hiQuality: true }, other: { hiQuality: false }, parameters: autoFilter },
    { worklet: autoFilterWorklet, name: 'Type', one: { mode: 'lowpass' }, other: { mode: 'bandpass' }, parameters: autoFilter },
    { worklet: autoFilterWorklet, name: 'Slope', one: { slope: 24 }, other: { slope: 12 }, parameters: autoFilter },
    { worklet: autoFilterWorklet, name: 'Clip', state: { hiQuality: true }, one: { clip: true }, other: { clip: false }, parameters: autoFilter },
    { worklet: loFiWorklet, name: 'Pre filter', one: { preFilter: true }, other: { preFilter: false }, parameters: lofi },
    { worklet: loFiWorklet, name: 'Post filter', one: { postFilter: true }, other: { postFilter: false }, parameters: lofi },
  ]

  const heard = async (row: Row, on: State, off: State, early: boolean) => {
    const rig = await create(row.worklet.modulePath, row.worklet.processorName, row.kind)
    const parameters = row.parameters ?? {}
    let revision = 0

    const set = (position: State) => {
      const state = { enabled: true, ...row.state, ...position }

      if (row.worklet === compressorWorklet) rig.processor.port.onmessage?.({ data: { type: 'params', params: state } })
      else configure(rig.processor, ++revision, state)
    }

    const low = sine(100, 0.3, 69 * BLOCK)
    const high = sine(1700, 0.2, 69 * BLOCK)
    const sound = low.map((sample, n) => sample + high[n] + 0.05)
    set(on)
    render(rig, sound, row.first ?? parameters)

    if (row.first) render(rig, sound, parameters)

    if (early) set(off)
    render(rig, new Float32Array(1200 * BLOCK), parameters)
    set(off)
    render(rig, new Float32Array(300 * BLOCK), parameters)
    set(on)

    return render(rig, sound, parameters)
  }

  for (const row of rows) {
    test(`${row.kind ?? row.worklet.processorName}: ${row.name}`, async () => {
      for (const [on, off] of [[row.one, row.other], [row.other, row.one]]) {
        const [device, twin] = await Promise.all([true, false].map((early) => heard(row, on, off, early)))
        expect(dB(device.reduce((most, sample, n) => Math.max(most, Math.abs(sample - twin[n])), 0) / 0.5)).toBeLessThan(-115)
      }
    })
  }
})
