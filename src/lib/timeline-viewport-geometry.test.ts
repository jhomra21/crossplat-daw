import { describe, expect, test } from 'bun:test'
import {
  clampedVisibleStartSec,
  createTimelineViewport,
  visibleDurationSec,
  visibleEndSec,
  viewportXToTime,
} from './timeline-viewport-geometry'

const viewport = {
  visibleStartSec: 10,
  viewportWidthPx: 1000,
  pixelsPerSecond: 100,
  durationSec: 60,
}

describe('timeline viewport geometry', () => {
  test('derives a clamped visible range without multiplying duration by scale', () => {
    expect(visibleDurationSec(viewport)).toBe(10)
    expect(clampedVisibleStartSec(viewport)).toBe(10)
    expect(visibleEndSec(viewport)).toBe(20)
    expect(viewportXToTime(viewport, 500)).toBe(15)
  })

  test('projects a nonzero-origin viewport into project time', () => {
    expect(createTimelineViewport(viewport).xToTime(250)).toBe(12.5)
  })
})
