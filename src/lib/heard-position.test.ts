import { expect, test } from 'bun:test'
import { heardFrame, heardPath, pathSecAt, type HeardAnchor } from '~/lib/heard-position'
import { arrangementFrameAt, initialPositionSegments } from '~/lib/portable-playback-state'

// The playhead shows the song that leaves the output device now. It could: move before the first sample is heard, start with a jump,
// run ahead by the effects' delay or by the device's, drift when the device's delay changes, or stop at a clock that is not there yet.
const rate = 48_000

// A device that plays context time `sec` at `performanceMs`.
const device = (sec: number, performanceMs: number, currentTime = sec) => ({ currentTime, sampleRate: rate, outputLatency: 0.03,
  getOutputTimestamp: () => ({ contextTime: sec, performanceTime: performanceMs }) })

// Song frame 96,128 ends the block that ends at context frame 480,128; the graph delays the song by 2,048 frames.
const anchor: HeardAnchor = { frame: 96_128, contextFrame: 480_128, latencyFrames: 2_048, startFrame: 96_000 }
const firstHeardMs = 1_000 + (480_000 + 2_048 - 9.9 * rate) / rate * 1000

test('the playhead stands at the start until its first sample is heard and moves on from there', () => {
  const at = (ms: number) => heardFrame(anchor, device(9.9, 1_000), ms)
  expect(at(1_000)).toBe(96_000)
  expect(at(firstHeardMs - 0.01)).toBe(96_000)
  expect(at(firstHeardMs + 10)).toBeCloseTo(96_480, 3)
  expect(at(firstHeardMs + 1_000)).toBeCloseTo(144_000, 3)
})

test('a report in the middle of a block of another size names the same moment', () => {
  const later: HeardAnchor = { ...anchor, frame: 96_128 + 2_400, contextFrame: 480_128 + 2_400 }
  expect(heardFrame(later, device(10.5, 1_600), 1_700)).toBeCloseTo(heardFrame(anchor, device(9.9, 1_000), 1_700), 3)
})

test('a device whose delay grows holds the playhead back by as much', () => {
  const before = heardFrame(anchor, device(12, 3_100), 3_100)
  expect(heardFrame(anchor, device(12 - 0.02, 3_100), 3_100)).toBeCloseTo(before - 0.02 * rate, 3)
})

test('a device that has not played yet is read from its clock and its stated delay', () => {
  expect(heardFrame(anchor, { ...device(0, 0), currentTime: 11 }, 5_000)).toBeCloseTo((11 - 0.03) * rate - 480_128 + 96_128 - 2_048, 3)
})

// The display moves the line along a path without asking again. The path could: leave before the first sample is heard, miss a loop's
// end, show a loop that was edited, run out, or keep to a device's old delay. Replacing it all the time would cost what it saves.
const straight = initialPositionSegments({ state: 'playing', playheadSec: 2, loopEnabled: false, loopStartSec: 0, loopEndSec: 0 }, rate)
const looped = initialPositionSegments({ state: 'playing', playheadSec: 2, loopEnabled: true, loopStartSec: 2, loopEndSec: 2.5 }, rate)

test('the path is where the playhead is heard at every moment it covers', () => {
  for (const segments of [straight, looped]) {
    const path = heardPath(undefined, { anchor, segments, clock: device(9.9, 1_000), nowMs: 1_000 })
    expect(path.points.at(-1)?.ms).toBeGreaterThanOrEqual(2_900)

    for (let ms = 1_000.5; ms < 2_900; ms += 7) {
      expect(pathSecAt(path, ms)).toBeCloseTo(arrangementFrameAt(segments, heardFrame(anchor, device(9.9, 1_000), ms)) / rate, 4)
    }
  }
})

test('a path stays while it is right and is replaced when it is not', () => {
  const at = (nowMs: number, lateSec = 0, segments = looped) => ({ anchor, segments, clock: device(9.9 + (nowMs - 1_000) / 1000 - lateSec, nowMs), nowMs })
  const path = heardPath(undefined, at(1_000))
  expect(heardPath(path, at(1_400))).toBe(path)
  expect(heardPath(path, at(1_400, 0.001))).toBe(path)
  const held = heardPath(path, at(1_400, 0.02))
  expect(pathSecAt(held, 1_450)).toBeCloseTo(pathSecAt(path, 1_430), 3)
  expect(pathSecAt(heardPath(path, at(1_700, 0, straight)), 1_800)).toBeGreaterThan(2.5)
  const end = path.points.at(-1)?.ms ?? 0
  expect(heardPath(path, at(end - 100)).points.at(-1)?.ms).toBeGreaterThan(end + 1_000)
})
