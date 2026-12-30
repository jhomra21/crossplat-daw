import { expect, test } from 'bun:test'
import {
  drawnSpanPx,
  getTimelineClipViewportSlice,
  intersectTimelineRangeWithViewport,
  projectTimelineTimeToViewport,
  timelineRunwayOriginPx,
  timelineRunwayWidthPx,
} from './timeline-viewport-geometry'
import { clampSampleDetailWaveformViewport } from './sample-detail-waveform-viewport'

const slice = (clipStartSec: number, clipDurationSec: number, startSec: number, endSec: number) => (
  getTimelineClipViewportSlice({
    clipStartSec,
    clipDurationSec,
    visibleRange: { startSec, endSec },
    pixelsPerSecond: 100,
  })
)

test('renders only the middle intersection of a long selected clip', () => {
  expect(slice(0, 100, 40, 50)).toEqual({
    startSec: 40,
    endSec: 50,
    startPx: 0,
    widthPx: 1000,
    hasLeftBoundary: false,
    hasRightBoundary: false,
  })
})

test('exposes only the left resize boundary when the right edge is offscreen', () => {
  expect(slice(10, 100, 0, 20)).toMatchObject({
    startSec: 10,
    endSec: 20,
    hasLeftBoundary: true,
    hasRightBoundary: false,
  })
})

test('exposes only the right resize boundary when the left edge is offscreen', () => {
  expect(slice(0, 20, 10, 30)).toMatchObject({
    startSec: 10,
    endSec: 20,
    hasLeftBoundary: false,
    hasRightBoundary: true,
  })
})

test('does not mount an offscreen clip intersection', () => {
  expect(slice(0, 10, 20, 30)).toBeNull()
})

test('clamps a sample detail viewport after same-clip source metadata changes', () => {
  expect(clampSampleDetailWaveformViewport(
    { startSec: 8, endSec: 12 },
    { clipDurationSec: 9, sampleRate: 48_000 },
  )).toEqual({ startSec: 5, endSec: 9 })
  expect(clampSampleDetailWaveformViewport(
    { startSec: 0, endSec: 1 },
    { clipDurationSec: 1, sampleRate: 96_000 },
  )).toEqual({ startSec: 0, endSec: 1 })
})

test('bounds an extreme-zoom selection overlay to the viewport', () => {
  const projection = intersectTimelineRangeWithViewport({
    range: { startSec: 0, endSec: 1_000_000 },
    visibleStartSec: 500_000,
    viewportWidthPx: 1000,
    pixelsPerSecond: 480_000,
  })

  expect(projection?.leftPx).toBe(0)
  expect(projection?.widthPx).toBeCloseTo(1000)
  expect(projection?.widthPx).toBeLessThanOrEqual(1000)
})

test('bounds a collapsed long clip overlay to the viewport', () => {
  const projection = intersectTimelineRangeWithViewport({
    range: { startSec: 0, endSec: 10_000 },
    visibleStartSec: 2_000,
    viewportWidthPx: 800,
    pixelsPerSecond: 480_000,
  })

  expect(projection).toEqual({ leftPx: 0, widthPx: 800 })
  expect(projection?.widthPx).toBeLessThanOrEqual(800)
})

test('does not project a distant playhead outside the viewport', () => {
  const geometry = {
    visibleStartSec: 360,
    viewportWidthPx: 1_000,
    pixelsPerSecond: 480_000,
    durationSec: 600,
  }

  expect(projectTimelineTimeToViewport(geometry, 359)).toBeNull()
  expect(projectTimelineTimeToViewport(geometry, 360)).toBe(0)
  expect(projectTimelineTimeToViewport(geometry, 360 + 1_000 / 480_000)).toBe(1_000)
  expect(projectTimelineTimeToViewport(geometry, 600)).toBeNull()
})

test('a project wider than the runway keeps the view inside it, from the start to the end', () => {
  const contentWidthPx = 1_000_000
  const viewportWidthPx = 1_000
  let originPx = 0

  for (const step of [300, -300]) {
    const last = contentWidthPx - viewportWidthPx

    for (let moved = 0; moved <= last; moved += Math.abs(step)) {
      const visibleStartPx = step > 0 ? moved : last - moved
      originPx = timelineRunwayOriginPx({ previousOriginPx: originPx, visibleStartPx, viewportWidthPx, contentWidthPx })
      const leftPx = visibleStartPx - originPx
      const maxLeftPx = timelineRunwayWidthPx(contentWidthPx, viewportWidthPx) - viewportWidthPx

      expect(leftPx).toBeGreaterThanOrEqual(0)
      expect(leftPx).toBeLessThanOrEqual(maxLeftPx)

      // The browser stops at the runway's ends, so those may only be reached where the project ends too.
      if (leftPx < 1_000) expect(originPx).toBe(0)

      if (leftPx > maxLeftPx - 1_000) expect(originPx).toBe(contentWidthPx - viewportWidthPx - maxLeftPx)
    }
  }
})

test('the drawn window covers the view at every position and never changes size', () => {
  const sizes = new Set<number>()

  for (let viewStartPx = 0; viewStartPx <= 9_000.4; viewStartPx += 7.3) {
    const span = drawnSpanPx({ viewStartPx, viewSizePx: 1_000, contentSizePx: 10_000.4, marginPx: 256 })
    sizes.add(span.sizePx)
    expect(span.startPx).toBeLessThanOrEqual(viewStartPx)
    expect(span.startPx + span.sizePx).toBeGreaterThanOrEqual(viewStartPx + 1_000 - 1)
  }

  expect(sizes.size).toBe(1)
})
