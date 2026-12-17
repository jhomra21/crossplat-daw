import { describe, expect, test } from 'bun:test'
import type { Clip, Track } from '@daw-browser/timeline-core/types'
import {
  createRangeDragPreviews,
  isPointInRangeSelection,
  RANGE_DRAG_PREVIEW_PREFIX,
  rangeDragDestinationSec,
  shiftRangeDragPreviews,
} from './timeline-range-drag'

const range = { startSec: 4, endSec: 8, trackIds: ['a', 'b'], primaryTrackId: 'a' }

describe('isPointInRangeSelection', () => {
  test('is true inside the range in time and on one of its tracks', () => {
    expect(isPointInRangeSelection(range, { timeSec: 5, trackId: 'a' })).toBe(true)
    expect(isPointInRangeSelection(range, { timeSec: 7.9, trackId: 'b' })).toBe(true)
  })

  test('includes the start and excludes the end', () => {
    expect(isPointInRangeSelection(range, { timeSec: 4, trackId: 'a' })).toBe(true)
    expect(isPointInRangeSelection(range, { timeSec: 8, trackId: 'a' })).toBe(false)
  })

  test('is false outside the range in time', () => {
    expect(isPointInRangeSelection(range, { timeSec: 3.99, trackId: 'a' })).toBe(false)
    expect(isPointInRangeSelection(range, { timeSec: 12, trackId: 'a' })).toBe(false)
  })

  test('is false on a track outside the range or on no track', () => {
    expect(isPointInRangeSelection(range, { timeSec: 5, trackId: 'c' })).toBe(false)
    expect(isPointInRangeSelection(range, { timeSec: 5, trackId: undefined })).toBe(false)
  })
})

describe('rangeDragDestinationSec', () => {
  // 120 BPM, sixteenth notes: a grid step is 0.125 s.
  const grid = { enabled: true, bpm: 120, denominator: 16 }

  test('snaps the moved start to the grid when the grid is on', () => {
    expect(rangeDragDestinationSec({ range, deltaSec: 1.07, grid })).toBe(5.125)
    expect(rangeDragDestinationSec({ range, deltaSec: 1.06, grid })).toBe(5)
  })

  test('keeps the exact moved start when the grid is off', () => {
    expect(rangeDragDestinationSec({ range, deltaSec: 1.07, grid: { ...grid, enabled: false } })).toBeCloseTo(5.07, 9)
  })

  test('clamps at zero, with the grid on or off', () => {
    expect(rangeDragDestinationSec({ range, deltaSec: -10, grid })).toBe(0)
    expect(rangeDragDestinationSec({ range, deltaSec: -10, grid: { ...grid, enabled: false } })).toBe(0)
  })

  test('a zero delta lands on the start of a range that is on the grid', () => {
    expect(rangeDragDestinationSec({ range, deltaSec: 0, grid })).toBe(4)
  })
})

describe('createRangeDragPreviews', () => {
  const clip = (id: string, startSec: number, duration: number): Clip<AudioBuffer> => ({
    id, name: id, startSec, duration, color: '#fff', midi: { wave: 'sine', notes: [] },
  })

  const tracks: Track<AudioBuffer>[] = [
    { id: 'a', name: 'A', volume: 1, clips: [clip('a1', 2, 4)] },
    { id: 'b', name: 'B', volume: 1, clips: [clip('b1', 20, 1)] },
  ]

  test('places a ghost of the selected part of each clip at the destination, on the same track', () => {
    const previews = createRangeDragPreviews({ tracks, range: { startSec: 3, endSec: 5, trackIds: ['a', 'b'], primaryTrackId: 'a' }, destinationStartSec: 10, bpm: 120 })

    expect([...previews.keys()]).toEqual(['a'])
    const ghosts = previews.get('a') ?? []
    expect(ghosts).toHaveLength(1)
    expect(ghosts[0]?.id).toBe(RANGE_DRAG_PREVIEW_PREFIX + 'a1')
    expect(ghosts[0]?.startSec).toBe(10)
    expect(ghosts[0]?.duration).toBe(2)
  })

  test('keeps the gap between two clips inside the range', () => {
    const gapped: Track<AudioBuffer>[] = [{ id: 'a', name: 'A', volume: 1, clips: [clip('a1', 1, 2), clip('a2', 5, 2)] }]
    const previews = createRangeDragPreviews({ tracks: gapped, range: { startSec: 2, endSec: 6, trackIds: ['a'], primaryTrackId: 'a' }, destinationStartSec: 10, bpm: 120 })
    const ghosts = previews.get('a') ?? []

    expect(ghosts.map((ghost) => [ghost.startSec, ghost.duration])).toEqual([[10, 1], [13, 1]])
  })

  test('shifting the previews moves every ghost by the same amount and leaves the originals alone', () => {
    const base = createRangeDragPreviews({ tracks, range: { startSec: 3, endSec: 5, trackIds: ['a'], primaryTrackId: 'a' }, destinationStartSec: 3, bpm: 120 })
    const shifted = shiftRangeDragPreviews(base, 4)

    expect(shifted.get('a')?.map((ghost) => ghost.startSec)).toEqual([7])
    expect(base.get('a')?.map((ghost) => ghost.startSec)).toEqual([3])
  })

  test('is empty when no clip lies in the range', () => {
    expect(createRangeDragPreviews({ tracks, range: { startSec: 7, endSec: 9, trackIds: ['a'], primaryTrackId: 'a' }, destinationStartSec: 1, bpm: 120 }).size).toBe(0)
  })
})
