import { expect, test } from 'bun:test'

import { crossfadePlayback, planCreateFade, resolveTrackCrossfades, trackCrossfadeLimits, withoutCrossfade, type CrossfadeClip } from './clip-crossfades'
import { clipFadesEqual, normalizeClipFades, type ClipFades } from './clip-fades'

// How a crossfade could be made where it must not be, and what catches each: every case below is a pair that must stay plain.
const sourceSec = 6
const bpm = 120
const source = () => sourceSec

type ClipInput = Partial<Omit<CrossfadeClip, 'fades'>> & { fades?: Partial<ClipFades> }

const clip = (id: string, startSec: number, duration: number, { fades, ...extra }: ClipInput = {}): CrossfadeClip => ({
  id, startSec, duration, bufferOffsetSec: 0, ...extra, fades: fades && normalizeClipFades(fades, duration),
})

const crossfaded = (incoming: ClipInput = {}, outgoing: ClipInput = {}) => [
  clip('a', 2, 2, outgoing),
  clip('b', 4, 2, { bufferOffsetSec: 1, fades: { fadeInSec: 0.5, crossfadeBeforeSec: 0.5 }, ...incoming }),
]

const active = (clips: readonly CrossfadeClip[]) => resolveTrackCrossfades(clips, source, bpm)

test('touching audio clips with audio beyond their edges crossfade', () => {
  const crossfade = active(crossfaded()).get('b')

  expect(crossfade).toMatchObject({ outgoingId: 'a', borderSec: 4, beforeSec: 0.5, afterSec: 0.5 })
})

test.each([
  ['a gap of a frame', crossfaded({ startSec: 4 + 1 / 48_000 })],
  ['an overlap of a frame', crossfaded({ startSec: 4 - 1 / 48_000 })],
  ['a gap of a second', crossfaded({ startSec: 5 })],
  ['an incoming clip with no pre-roll and no after', crossfaded({ bufferOffsetSec: 0, fades: { fadeInSec: 0, crossfadeBeforeSec: 0.5 } })],
  ['an incoming MIDI clip', crossfaded({ midi: { wave: 'sine', notes: [] } })],
  ['an outgoing MIDI clip', crossfaded({}, { midi: { wave: 'sine', notes: [] } })],
  ['an incoming Stretch warp', crossfaded({ audioWarp: { enabled: true, mode: 'stretch', sourceBpm: 100 } })],
  ['an outgoing beat offset warp', crossfaded({}, { audioWarp: { enabled: true, mode: 'repitch', sourceBpm: 100, sourceBeatOffset: 0.25 } })],
  ['a zero-length crossfade', crossfaded({ fades: { fadeInSec: 0, crossfadeBeforeSec: 0 } })],
  ['a clip without the crossfade field', crossfaded({ fades: { fadeInSec: 0.5 } })],
])('%s does not crossfade', (_name, clips) => {
  expect(active(clips).size).toBe(0)
  expect(crossfadePlayback(clips, active(clips)).size).toBe(0)
})

test('an unloaded source on either side leaves the pair plain', () => {
  expect(resolveTrackCrossfades(crossfaded(), (clip) => clip.id === 'a' ? undefined : sourceSec, bpm).size).toBe(0)
  expect(resolveTrackCrossfades(crossfaded(), (clip) => clip.id === 'b' ? undefined : sourceSec, bpm).size).toBe(0)
})

test('the crossfade is clamped to the audio each clip has beyond its edge', () => {
  const clips = crossfaded({ bufferOffsetSec: 0.2, fades: { fadeInSec: 9, crossfadeBeforeSec: 9 } })
  const crossfade = active(clips).get('b')

  expect(crossfade?.beforeSec).toBeCloseTo(0.2, 6)
  expect(crossfade?.afterSec).toBeLessThanOrEqual(2)
})

test('the outgoing clip tail limits the after side', () => {
  // The first clip plays 5.5 s of a 6 s file, so only 0.5 s of it is left after its end.
  const clips = [clip('a', 2, 5.5), clip('b', 7.5, 2, { bufferOffsetSec: 1, fades: { fadeInSec: 2, crossfadeBeforeSec: 0.5 } })]

  expect(active(clips).get('b')?.afterSec).toBeCloseTo(0.5, 6)
})

test('a crossfade cannot take the fade the outgoing clip already has at its start', () => {
  const clips = crossfaded({}, { fades: { fadeInSec: 1.8 } })

  expect(active(clips).get('b')?.beforeSec).toBeCloseTo(0.2, 6)
})

test('the outgoing fade mirrors the incoming one over the same frames', () => {
  const clips = crossfaded({ fades: { fadeInSec: 0.5, crossfadeBeforeSec: 0.5, fadeInCurve: 0.4, fadeInCurvePosition: 0.3 } })
  const playback = crossfadePlayback(clips, active(clips))

  expect(playback.get('a')?.fadeOut).toEqual({ startSec: 3.5, endSec: 4.5, curve: -0.4, curvePosition: 0.3 })
  expect(playback.get('b')?.fadeIn).toEqual({ startSec: 3.5, endSec: 4.5, curve: 0.4, curvePosition: 0.3 })
  expect(playback.get('a')?.duration).toBeCloseTo(2.5, 9)
  expect(playback.get('b')?.startSec).toBeCloseTo(3.5, 9)
  expect(playback.get('b')?.bufferOffsetSec).toBeCloseTo(0.5, 9)
})

test('limits are reported for touching pairs and refused for others', () => {
  expect(trackCrossfadeLimits(crossfaded(), source, bpm).get('b')).toMatchObject({ outgoingId: 'a', maxBeforeSec: 1, maxAfterSec: 2 })
  expect(trackCrossfadeLimits(crossfaded({ startSec: 5 }), source, bpm).size).toBe(0)
})

test('removing a crossfade clears it and the start fade it set', () => {
  const fades = withoutCrossfade({ duration: 2, fades: normalizeClipFades({ fadeInSec: 0.5, crossfadeBeforeSec: 0.5, fadeOutSec: 0.3 }, 2) })

  expect(fades.crossfadeBeforeSec).toBeUndefined()
  expect(fades.fadeInSec).toBe(0)
  expect(fades.fadeOutSec).toBe(0.3)
})

test('Create Fade/Crossfade over a border crosses exactly the selected span, clamped to the audio there', () => {
  const clips = [clip('a', 2, 2), clip('b', 4, 2, { bufferOffsetSec: 0.25 })]
  const plan = planCreateFade(clips, { startSec: 3.5, endSec: 5 }, source, bpm)

  expect('clip' in plan && plan.clip.id).toBe('b')
  expect('clip' in plan && plan.fades.crossfadeBeforeSec).toBeCloseTo(0.25, 6)
  expect('clip' in plan && plan.fades.fadeInSec).toBeCloseTo(1, 6)
})

test.each([
  ['a range inside one clip', [clip('a', 2, 2), clip('b', 4, 2, { bufferOffsetSec: 1 })], { startSec: 2.5, endSec: 3.5 }],
  ['a range over a gap', [clip('a', 2, 2), clip('b', 5, 2, { bufferOffsetSec: 1 })], { startSec: 3.5, endSec: 5.5 }],
  ['a range over two clips with no audio beyond their edges', [clip('a', 2, 2, { bufferOffsetSec: 4 }), clip('b', 4, 2)], { startSec: 3.5, endSec: 4.5 }],
  ['a range over a MIDI neighbour', [clip('a', 2, 2, { midi: { wave: 'sine', notes: [] } }), clip('b', 4, 2, { bufferOffsetSec: 1 })], { startSec: 3.5, endSec: 4.5 }],
])('Create Fade/Crossfade refuses %s', (_name, clips, range) => {
  expect('reason' in planCreateFade(clips, range, source, bpm)).toBe(true)
})

test('Create Fade/Crossfade over a clip edge makes a plain fade of that length', () => {
  const lone = [clip('a', 2, 2)]
  const fadeIn = planCreateFade(lone, { startSec: 1.5, endSec: 2.5 }, source, bpm)
  const fadeOut = planCreateFade(lone, { startSec: 3.5, endSec: 4.5 }, source, bpm)

  expect('fades' in fadeIn && fadeIn.fades.fadeInSec).toBeCloseTo(0.5, 6)
  expect('fades' in fadeOut && fadeOut.fades.fadeOutSec).toBeCloseTo(0.5, 6)
  expect('fades' in fadeIn && fadeIn.fades.crossfadeBeforeSec).toBeUndefined()
})

test('a normalized crossfade survives equality and is never equal to a plain fade of the same length', () => {
  const crossfade = normalizeClipFades({ fadeInSec: 0.5, crossfadeBeforeSec: 0.25 }, 2)
  const plain = normalizeClipFades({ fadeInSec: 0.5 }, 2)

  expect(clipFadesEqual(crossfade, plain, 2)).toBe(false)
  expect(clipFadesEqual(crossfade, { fadeInSec: 0.5, crossfadeBeforeSec: 0.25 }, 2)).toBe(true)
})
