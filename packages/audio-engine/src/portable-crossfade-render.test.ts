// Crossfades rendered through the shipped export Worker and the production Wasm core.
//
// How a crossfade could be wrong, and the case that catches it
// - the two sides do not add up to 1                 -> a split sine crossfaded equals the unsplit file; two DC clips stay flat
// - a click where the clips meet                     -> a sine into a DC clip has no step; the same pair hard-cut does
// - one side's region or curve differs from the other -> every curved case equals the reference at every frame
// - a side with nothing hidden under it plays wrong  -> region of zero length on either side
// - a warped clip's hidden source is read at the wrong rate -> repitch-warped split
// - the schedule differs from the live engine's     -> the projected events carry one pair of region frames, curves mirrored
import { expect, test } from 'bun:test'
import type { Clip, Track } from '@daw-browser/timeline-core/types'
import { normalizeClipFades, type ClipFades } from '@daw-browser/timeline-core/clip-fades'
import { PlanarAudioBuffer } from './portable-export-comparison-project'
import { compilePortableExportSnapshot } from './portable-export-snapshot'
import { renderThroughExportWorker } from './portable-export-render-harness'

const rate = 48_000
const lengthSec = 1
const borderSec = 0.6
const timeout = 120_000

const buffer = (generate: (timeSec: number) => number) => {
  const samples = Float32Array.from({ length: rate * lengthSec }, (_, frame) => generate(frame / rate))

  return new PlanarAudioBuffer([samples, samples.slice()], rate)
}

const sine = buffer((time) => 0.5 * Math.sin(2 * Math.PI * 1000 * time))
const quietSine = buffer((time) => 0.05 * Math.sin(2 * Math.PI * 1000 * time))
const dc = buffer(() => 0.5)

const clip = (id: string, source: AudioBuffer, startSec: number, duration: number, extra: Partial<Clip<AudioBuffer>> = {}): Clip<AudioBuffer> => ({
  id, name: id, color: '#fff', startSec, duration, sourceAssetKey: id === 'whole' ? 'one' : source === sine ? 'sine' : source === dc ? 'dc' : 'quiet', buffer: source, ...extra,
})

const audio = (clips: Clip<AudioBuffer>[]): Track<AudioBuffer>[] => [{ id: 'audio', name: 'Audio', volume: 1, clips }]

const render = async (tracks: Track<AudioBuffer>[]) => {
  const snapshot = compilePortableExportSnapshot({
    tracks,
    bpm: 120,
    range: { mode: 'custom', startSec: 0, endSec: 1.4 },
    sampleRateHz: rate,
    revision: 1,
    epoch: 1,
    firstSequence: 1,
    fx: { masterFxInstances: [], trackFx: {} },
    automationEnvelopes: [],
  })

  if (!snapshot.supported) throw new Error(snapshot.reasons.join('\n'))

  const rendered = await renderThroughExportWorker(snapshot, { sampleRateHz: rate, frameCount: Math.round(1.4 * rate) + snapshot.graphLatencyFrames })
  expect(rendered.failures).toEqual([])

  return rendered.planes[0].subarray(snapshot.graphLatencyFrames)
}


const maxDifference = (left: Float32Array, right: Float32Array) => left.reduce((worst, sample, index) => Math.max(worst, Math.abs(sample - (right[index] ?? 0))), 0)

const maxStep = (samples: Float32Array, from: number, to: number) => {
  let worst = 0

  for (let index = from + 1; index < to; index += 1) worst = Math.max(worst, Math.abs((samples[index] ?? 0) - (samples[index - 1] ?? 0)))

  return worst
}

// One file played from 0.2 s, cut at 0.6 s into the clip A (source 0 to 0.4 s) and the clip B (source from 0.4 s).
const splitPair = (source: AudioBuffer, fades: Partial<ClipFades> | undefined, extra: Partial<Clip<AudioBuffer>> = {}) => {
  const warped = extra.audioWarp?.enabled === true ? 1.2 : 1

  return [
    clip('a', source, 0.2, 0.4, extra),
    clip('b', source, borderSec, 0.4, { ...extra, bufferOffsetSec: 0.4 * warped, fades: fades && normalizeClipFades(fades, 0.4) }),
  ]
}

const whole = (source: AudioBuffer, extra: Partial<Clip<AudioBuffer>> = {}) => audio([clip('whole', source, 0.2, 0.8, extra)])

const crossfade = (beforeSec: number, afterSec: number, curve = 0, curvePosition = 0.5): ClipFades => ({
  fadeInSec: afterSec, fadeOutSec: 0, fadeInCurve: curve, fadeOutCurve: 0, fadeInCurvePosition: curvePosition, crossfadeBeforeSec: beforeSec,
})

const cases: Array<[string, ClipFades, Partial<Clip<AudioBuffer>>]> = [
  ['a linear crossfade centred on the border', crossfade(0.025, 0.025), {}],
  ['a curved crossfade with its slope handle moved', crossfade(0.04, 0.02, 0.6, 0.3), {}],
  ['a crossfade that only reaches into the clip before the border', crossfade(0.05, 0), {}],
  ['a crossfade that only reaches past the border', crossfade(0, 0.05), {}],
  ['a crossfade between Re-Pitch warped clips', crossfade(0.03, 0.03, -0.4, 0.6), { audioWarp: { enabled: true, mode: 'repitch', sourceBpm: 100 } }],
]

for (const [name, fades, extra] of cases) {
  test(`${name} reproduces the unsplit file at every frame`, async () => {
    const reference = await render(whole(sine, extra))
    const crossfaded = await render(audio(splitPair(sine, fades, extra)))

    expect(maxDifference(crossfaded, reference)).toBeLessThan(2e-5)
  }, timeout)
}

test('two flat clips stay flat through a crossfade, and a sine into a flat clip has no step where a hard cut has one', async () => {
  const flatReference = await render(whole(dc))
  const flat = await render(audio(splitPair(dc, crossfade(0.025, 0.025))))
  expect(maxDifference(flat, flatReference)).toBeLessThan(2e-5)

  const from = (fades: Partial<ClipFades> | undefined) => audio([clip('a', quietSine, 0.2, 0.4), clip('b', dc, borderSec, 0.4, { bufferOffsetSec: 0.4, fades: fades && normalizeClipFades(fades, 0.4) })])
  const hardCut = await render(from(undefined))
  const crossfaded = await render(from(crossfade(0.025, 0.025)))
  const around = [Math.round((borderSec - 0.05) * rate), Math.round((borderSec + 0.05) * rate)] as const

  expect(maxStep(hardCut, ...around)).toBeGreaterThan(0.2)
  expect(maxStep(crossfaded, ...around)).toBeLessThan(0.02)
}, timeout)

test('a crossfade between clips that have no audio past their edges is not played', async () => {
  const solid = [clip('a', sine, 0.2, 1, { sourceAssetKey: 'sine' }), clip('b', sine, 1.2, 0.2, { fades: crossfade(0.05, 0.05) })]
  const plain = [clip('a', sine, 0.2, 1, { sourceAssetKey: 'sine' }), clip('b', sine, 1.2, 0.2, { fades: { fadeInSec: 0.05, fadeOutSec: 0, fadeInCurve: 0, fadeOutCurve: 0 } })]

  expect(maxDifference(await render(audio(solid)), await render(audio(plain)))).toBe(0)
}, timeout)

test('both sides of a crossfade are scheduled on the same two frames with mirrored curves', () => {
  const tracks = audio(splitPair(sine, crossfade(0.04, 0.02, 0.6, 0.3)))

  const snapshot = compilePortableExportSnapshot({
    tracks, bpm: 120, range: { mode: 'custom', startSec: 0, endSec: 1.4 }, sampleRateHz: rate, revision: 1, epoch: 1, firstSequence: 1, fx: { masterFxInstances: [], trackFx: {} }, automationEnvelopes: [],
  })

  if (!snapshot.supported) throw new Error(snapshot.reasons.join('\n'))
  const [outgoing, incoming] = snapshot.events.toSorted((left, right) => left.startFrame - right.startFrame)

  expect(outgoing?.fadeOutStartFrame).toBe(incoming?.fadeInStartFrame)
  expect(outgoing?.fadeOutEndFrame).toBe(incoming?.fadeInEndFrame)
  expect(outgoing?.fadeOutCurve).toBe(-(incoming?.fadeInCurve ?? 0))
  expect(outgoing?.fadeOutCurvePosition).toBe(incoming?.fadeInCurvePosition)
  expect(incoming?.fadeInStartFrame).toBe(Math.round((borderSec - 0.04) * rate))
  expect(incoming?.startFrame).toBe(Math.round((borderSec - 0.04) * rate))
  expect(outgoing?.stopFrame).toBe(Math.round((borderSec + 0.02) * rate))
})

test('a render that starts inside the crossfade carries the same samples as the full render', async () => {
  const tracks = audio(splitPair(sine, crossfade(0.04, 0.04)))
  const startSec = borderSec - 0.01
  const common = { tracks, bpm: 120, sampleRateHz: rate, revision: 1, epoch: 1, firstSequence: 1, fx: { masterFxInstances: [], trackFx: {} }, automationEnvelopes: [] }
  const full = await render(tracks)

  const partial = compilePortableExportSnapshot({ ...common, range: { mode: 'custom', startSec, endSec: 1.4 } })

  if (!partial.supported) throw new Error(partial.reasons.join('\n'))
  const rendered = await renderThroughExportWorker(partial, { sampleRateHz: rate, frameCount: Math.round((1.4 - startSec) * rate) + partial.graphLatencyFrames })
  const tail = rendered.planes[0].subarray(partial.graphLatencyFrames)

  expect(maxDifference(tail.subarray(0, 2000), full.subarray(Math.round(startSec * rate), Math.round(startSec * rate) + 2000))).toBeLessThan(2e-5)
}, timeout)

