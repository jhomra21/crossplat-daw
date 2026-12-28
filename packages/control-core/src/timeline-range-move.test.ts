import { describe, expect, test } from 'bun:test'
import type { ProjectSnapshotV2 } from '@daw-browser/control'
import { buildTimelineRangeMovePatchV1 } from './timeline-range-move'
import type { TimelineRangeDeletePatchV1 } from './timeline-range-delete'

type Snapshot = Omit<ProjectSnapshotV2, 'version' | 'midiMappings' | 'trackFreezes' | 'locators'>

type Clip = Snapshot['clips'][number]

const clip = (input: Partial<Clip> & Pick<Clip, 'id' | 'startSec' | 'duration'>): Clip => ({
  trackId: 'track-1',
  name: input.id,
  leftPadSec: 0,
  bufferOffsetSec: 0,
  midiOffsetBeats: 0,
  ...input,
})

const snapshotWith = (clips: Clip[], automation: Snapshot['automation'] = []): Snapshot => ({
  project: {
    id: 'project-1',
    name: 'Project',
    revision: 0,
    tempoBpm: 120,
    timeSignature: { numerator: 4, denominator: 4 },
    loop: { enabled: false, startSec: 0, endSec: 8 },
    masterVolume: 0.8,
    updatedAt: 0,
  },
  tracks: [],
  clips,
  processors: [],
  automation,
  sidechains: [],
  assets: [],
  assetFolders: [],
})

const source = (durationSec: number): Clip['source'] => ({ assetId: 'asset-1', sourceKind: 'upload', durationSec })

const move = (
  clips: Clip[],
  startSec: number,
  endSec: number,
  toStartSec: number,
  automation: Snapshot['automation'] = [],
  trackIds: string[] = ['track-1'],
) => buildTimelineRangeMovePatchV1(snapshotWith(clips, automation), trackIds, startSec, endSec, toStartSec, 0)

// The clips that exist once the patch is applied, in time order per track.
const applied = (clips: Clip[], patch: TimelineRangeDeletePatchV1) => {
  const deleted = new Set(patch.clipDeletes.map((entry) => entry.clipId))
  const updates = new Map(patch.clipUpdates.map((entry) => [entry.clipId, entry.after]))

  return [
    ...clips.flatMap((entry) => deleted.has(entry.id) ? [] : [updates.get(entry.id) ?? entry]),
    ...patch.clipCreates.map((entry) => entry.after),
  ].sort((left, right) => left.trackId.localeCompare(right.trackId) || left.startSec - right.startSec)
}

const spans = (clips: Clip[], patch: TimelineRangeDeletePatchV1) => (
  applied(clips, patch).map((entry) => [entry.startSec, entry.startSec + entry.duration])
)

const expectNoOverlap = (clips: Clip[], patch: TimelineRangeDeletePatchV1) => {
  const result = applied(clips, patch)

  for (const [index, current] of result.entries()) {
    const next = result[index + 1]

    if (next && next.trackId === current.trackId) {
      expect(current.startSec + current.duration).toBeLessThanOrEqual(next.startSec + 1e-9)
    }
  }
}

const expectCreateSourcesSurvive = (clips: Clip[], patch: TimelineRangeDeletePatchV1) => {
  const surviving = new Set(applied(clips, patch).map((entry) => entry.id))

  for (const creation of patch.clipCreates) expect(surviving.has(creation.sourceClipId)).toBe(true)
  expect(new Set(applied(clips, patch).map((entry) => entry.id)).size).toBe(applied(clips, patch).length)
}

const volumeEnvelope = (extra: Snapshot['automation'][number]['points'] = []): Snapshot['automation'][number] => {
  const points: Snapshot['automation'][number]['points'] = [
    { id: 'p0', timeSec: 0, value: 0.1, interpolation: 'linear' },
    { id: 'p1', timeSec: 2, value: 0.2, interpolation: 'linear' },
    { id: 'p2', timeSec: 4, value: 0.4, interpolation: 'hold' },
    { id: 'p3', timeSec: 8, value: 0.8, interpolation: 'linear' },
    ...extra,
  ]

  return {
    target: { trackId: 'track-1' },
    parameterId: 'volume',
    enabled: true,
    points: points.sort((left, right) => left.timeSec - right.timeSec),
  }
}

describe('timeline range move patch: lifting the selection', () => {
  test('a selection over a clip start lifts the front and the rest keeps the id', () => {
    const clips = [clip({ id: 'a', startSec: 2, duration: 4 })]
    const patch = move(clips, 1, 3, 10)

    expect(patch.clipUpdates).toHaveLength(1)
    expect(patch.clipUpdates[0]).toMatchObject({ clipId: 'a', after: { startSec: 3, duration: 3 } })
    expect(patch.clipCreates).toHaveLength(1)
    expect(patch.clipCreates[0]).toMatchObject({ sourceClipId: 'a', after: { startSec: 11, duration: 1 } })
    expect(patch.clipDeletes).toEqual([])
  })

  test('a selection over a clip end lifts the tail and the rest keeps the id', () => {
    const clips = [clip({ id: 'a', startSec: 2, duration: 4 })]
    const patch = move(clips, 5, 8, 10)

    expect(patch.clipUpdates[0]).toMatchObject({ clipId: 'a', after: { startSec: 2, duration: 3 } })
    expect(patch.clipCreates[0]).toMatchObject({ sourceClipId: 'a', after: { startSec: 10, duration: 1 } })
  })

  test('a selection in the middle leaves two remainders and a lifted piece, the earliest keeps the id', () => {
    const clips = [clip({ id: 'a', startSec: 0, duration: 8 })]
    const patch = move(clips, 2, 4, 10)

    expect(patch.clipUpdates[0]).toMatchObject({ clipId: 'a', after: { startSec: 0, duration: 2 } })
    expect(patch.clipCreates.map((entry) => entry.after.startSec).sort((left, right) => left - right)).toEqual([4, 10])
    expect(patch.clipCreates.every((entry) => entry.sourceClipId === 'a')).toBe(true)
    expect(spans(clips, patch)).toEqual([[0, 2], [4, 8], [10, 12]])
  })

  test('a clip wholly inside the selection is one update that keeps its id', () => {
    const clips = [clip({ id: 'a', startSec: 3, duration: 2 })]
    const patch = move(clips, 2, 6, 10)

    expect(patch.clipCreates).toEqual([])
    expect(patch.clipDeletes).toEqual([])
    expect(patch.clipUpdates).toHaveLength(1)
    expect(patch.clipUpdates[0]).toMatchObject({ clipId: 'a', after: { id: 'a', startSec: 11, duration: 2 } })
  })

  test('a wholly selected clip keeps its id while its neighbour is cut', () => {
    const clips = [clip({ id: 'a', startSec: 0, duration: 4 }), clip({ id: 'b', startSec: 5, duration: 1 })]
    const patch = move(clips, 3, 7, 10)

    expect(patch.clipUpdates.find((entry) => entry.clipId === 'b')?.after).toMatchObject({ id: 'b', startSec: 12, duration: 1 })
    expect(patch.clipUpdates.find((entry) => entry.clipId === 'a')?.after).toMatchObject({ startSec: 0, duration: 3 })
    expect(patch.clipCreates).toHaveLength(1)
    expect(patch.clipCreates[0]).toMatchObject({ sourceClipId: 'a', after: { startSec: 10, duration: 1 } })
  })

  test('a selection over two clips and the gap keeps the spacing and replaces the destination under the gap too', () => {
    const clips = [
      clip({ id: 'a', startSec: 1, duration: 2 }),
      clip({ id: 'b', startSec: 5, duration: 2 }),
      clip({ id: 'c', startSec: 21.25, duration: 0.5 }),
    ]

    const patch = move(clips, 2, 6, 20)

    expect(spans(clips, patch)).toEqual([[1, 2], [6, 7], [20, 21], [23, 24]])
    expect(patch.clipDeletes.map((entry) => entry.clipId)).toEqual(['c'])
  })

  test('works over several tracks and ignores a track without clips in the range', () => {
    const clips = [
      clip({ id: 'a', startSec: 0, duration: 4 }),
      clip({ id: 'b', trackId: 'track-3', startSec: 0, duration: 4 }),
      clip({ id: 'far', trackId: 'track-3', startSec: 30, duration: 1 }),
    ]

    const patch = move(clips, 1, 3, 10, [], ['track-3', 'track-2', 'track-1'])

    expect(patch.trackIds).toEqual(['track-1', 'track-2', 'track-3'])
    expect(patch.clipCreates.map((entry) => entry.sourceClipId).sort()).toEqual(['a', 'a', 'b', 'b'])
    expect(patch.clipUpdates.some((entry) => entry.clipId === 'far')).toBe(false)
    expectNoOverlap(clips, patch)
  })
})

describe('timeline range move patch: clip content', () => {
  test('a MIDI clip keeps the content offset of the lifted piece and of the right remainder', () => {
    const clips = [clip({
      id: 'm',
      startSec: 0,
      duration: 8,
      midiOffsetBeats: 2,
      midi: { wave: 'sine', notes: [], cc: [], pitchBends: [], channelPressure: [], polyPressure: [], mappings: [] },
    })]

    const patch = move(clips, 2, 4, 10)
    const created = patch.clipCreates.map((entry) => entry.after).sort((left, right) => left.startSec - right.startSec)

    expect(patch.clipUpdates[0]?.after.midiOffsetBeats).toBe(2)
    expect(created[0]).toMatchObject({ startSec: 4, midiOffsetBeats: 2 + 8 })
    expect(created[1]).toMatchObject({ startSec: 10, duration: 2, midiOffsetBeats: 2 + 4 })
  })

  test('an audio clip offsets the buffer for the lifted piece and the right remainder', () => {
    const clips = [clip({ id: 'a', startSec: 0, duration: 8, source: source(8) })]
    const patch = move(clips, 2, 4, 10)
    const created = patch.clipCreates.map((entry) => entry.after).sort((left, right) => left.startSec - right.startSec)

    expect(created[0]).toMatchObject({ startSec: 4, bufferOffsetSec: 4 })
    expect(created[1]).toMatchObject({ startSec: 10, duration: 2, bufferOffsetSec: 2 })
  })

  test('consumes the left pad and the warp offset of a lifted piece like a copy does', () => {
    const clips = [clip({
      id: 'a',
      startSec: 3,
      duration: 5,
      leftPadSec: 2,
      bufferOffsetSec: 1,
      source: source(8),
    })]

    const patch = move(clips, 4, 6, 20)

    expect(patch.clipCreates.find((entry) => entry.after.startSec === 20)?.after).toMatchObject({ duration: 2, leftPadSec: 1, bufferOffsetSec: 1 })
  })

  test('outer fades stay on outer edges and cut edges get no fade', () => {
    const clips = [clip({
      id: 'a',
      startSec: 0,
      duration: 8,
      fades: { fadeInSec: 1, fadeOutSec: 1, fadeInCurve: 0, fadeOutCurve: 0 },
    })]

    const middle = move(clips, 2, 6, 20)
    const lifted = middle.clipCreates.find((entry) => entry.after.startSec === 20)?.after
    const right = middle.clipCreates.find((entry) => entry.after.startSec === 6)?.after

    expect(middle.clipUpdates[0]?.after.fades).toMatchObject({ fadeInSec: 1, fadeOutSec: 0 })
    expect(right?.fades).toMatchObject({ fadeInSec: 0, fadeOutSec: 1 })
    expect(lifted?.fades).toMatchObject({ fadeInSec: 0, fadeOutSec: 0 })

    const head = move(clips, 0, 4, 20)
    expect(head.clipCreates[0]?.after.fades).toMatchObject({ fadeInSec: 1, fadeOutSec: 0 })
  })

  test('a fade longer than the lifted piece is clamped to it', () => {
    const clips = [clip({
      id: 'a',
      startSec: 0,
      duration: 8,
      fades: { fadeInSec: 3, fadeOutSec: 0, fadeInCurve: 0, fadeOutCurve: 0 },
    })]

    const patch = move(clips, 0, 2, 20)

    expect(patch.clipCreates[0]?.after.fades?.fadeInSec).toBe(2)
  })
})

describe('timeline range move patch: the destination', () => {
  const lifted = () => clip({ id: 'src', startSec: 0, duration: 2 })

  test('trims a clip under the destination start', () => {
    const clips = [lifted(), clip({ id: 'd', startSec: 10, duration: 4 })]
    const patch = move(clips, 0, 2, 9)

    expect(patch.clipUpdates.find((entry) => entry.clipId === 'd')?.after).toMatchObject({ startSec: 11, duration: 3 })
    expect(spans(clips, patch)).toEqual([[9, 11], [11, 14]])
  })

  test('trims a clip under the destination end', () => {
    const clips = [lifted(), clip({ id: 'd', startSec: 10, duration: 4 })]
    const patch = move(clips, 0, 2, 13)

    expect(patch.clipUpdates.find((entry) => entry.clipId === 'd')?.after).toMatchObject({ startSec: 10, duration: 3 })
    expect(spans(clips, patch)).toEqual([[10, 13], [13, 15]])
  })

  test('splits a clip that contains the destination', () => {
    const clips = [lifted(), clip({ id: 'd', startSec: 10, duration: 4 })]
    const patch = move(clips, 0, 2, 11)

    expect(patch.clipUpdates.find((entry) => entry.clipId === 'd')?.after).toMatchObject({ startSec: 10, duration: 1 })
    expect(patch.clipCreates.find((entry) => entry.sourceClipId === 'd')?.after).toMatchObject({ startSec: 13, duration: 1 })
    expect(spans(clips, patch)).toEqual([[10, 11], [11, 13], [13, 14]])
  })

  test('deletes a clip fully covered by the destination', () => {
    const clips = [clip({ id: 'src', startSec: 0, duration: 6 }), clip({ id: 'd', startSec: 10, duration: 2 })]
    const patch = move(clips, 0, 6, 9)

    expect(patch.clipDeletes.map((entry) => entry.clipId)).toEqual(['d'])
    expect(spans(clips, patch)).toEqual([[9, 15]])
  })

  test('replaces several clips under the destination', () => {
    const clips = [
      clip({ id: 'src', startSec: 0, duration: 3 }),
      clip({ id: 'd', startSec: 10, duration: 2 }),
      clip({ id: 'e', startSec: 13, duration: 2 }),
    ]

    const patch = move(clips, 0, 3, 11)

    expect(spans(clips, patch)).toEqual([[10, 11], [11, 14], [14, 15]])
  })

  test('a selection that starts in empty space replaces the destination under its empty part', () => {
    const clips = [clip({ id: 'src', startSec: 4, duration: 2 }), clip({ id: 'd', startSec: 10, duration: 6 })]
    const patch = move(clips, 0, 6, 12)

    expect(spans(clips, patch)).toEqual([[10, 12], [16, 18]])
  })

  test('a track with nothing in the range but a clip at the destination is cut there', () => {
    const clips = [clip({ id: 'src', startSec: 4, duration: 2 }), clip({ id: 'far', trackId: 'track-2', startSec: 10, duration: 6 })]
    const patch = move(clips, 0, 6, 12, [], ['track-1', 'track-2'])

    expect(spans(clips, patch)).toEqual([[16, 18], [10, 12]])
    expect(patch.clipUpdates.find((entry) => entry.clipId === 'far')?.after).toMatchObject({ startSec: 10, duration: 2 })
    expect(patch.clipCreates.some((entry) => entry.sourceClipId === 'far')).toBe(false)
  })

  test('a track outside the selection is not touched', () => {
    const clips = [clip({ id: 'src', startSec: 4, duration: 2 }), clip({ id: 'other', trackId: 'track-2', startSec: 10, duration: 6 })]

    expect(move(clips, 0, 6, 12).clipUpdates.some((entry) => entry.clipId === 'other')).toBe(false)
  })

  test('moving onto itself by less than the selection keeps one clip per span', () => {
    const clips = [clip({ id: 'a', startSec: 0, duration: 8 })]
    const right = move(clips, 2, 6, 3)
    const left = move(clips, 2, 6, 1)

    expect(spans(clips, right)).toEqual([[0, 2], [3, 7], [7, 8]])
    expect(spans(clips, left)).toEqual([[0, 1], [1, 5], [6, 8]])
    expectNoOverlap(clips, right)
    expectNoOverlap(clips, left)
    expectCreateSourcesSurvive(clips, right)
    expectCreateSourcesSurvive(clips, left)
  })

  test('a source remainder fully covered by the destination disappears', () => {
    const clips = [clip({ id: 'a', startSec: 0, duration: 8 })]
    const patch = move(clips, 1, 7, 0)

    expect(spans(clips, patch)).toEqual([[0, 6], [7, 8]])
    expect(patch.clipUpdates[0]?.clipId).toBe('a')
    expect(patch.clipUpdates[0]?.after).toMatchObject({ startSec: 0, duration: 6 })
  })

  test('a destination equal to the source still cuts the range out of its clip', () => {
    const patch = move([clip({ id: 'a', startSec: 0, duration: 8 })], 2, 4, 2)

    expect(patch.clipUpdates[0]?.after).toMatchObject({ startSec: 0, duration: 2 })
    expect(patch.clipCreates.map((entry) => [entry.after.startSec, entry.after.duration])).toEqual([[2, 2], [4, 4]])
  })

  test('a destination equal to the source leaves a clip the range covers whole, and an empty selection moves nothing', () => {
    const empty = { trackIds: ['track-1'], clipDeletes: [], clipUpdates: [], clipCreates: [], automationUpdates: [] }

    expect(move([clip({ id: 'a', startSec: 2, duration: 2 })], 2, 4, 2)).toEqual(empty)
    expect(move([clip({ id: 'a', startSec: 0, duration: 8 })], 2, 2, 5)).toEqual(empty)
  })
})

describe('timeline range move patch: automation', () => {
  test('moves the points with boundary values and keeps the source curve continuous', () => {
    const patch = move([], 1, 5, 10, [volumeEnvelope()])
    const points = patch.automationUpdates[0]?.after.points

    expect(points?.map((point) => point.timeSec)).toEqual([0, 1, 5, 8, 10, 11, 13, 14])
    expect(points?.find((point) => point.timeSec === 1)?.value).toBeCloseTo(0.15, 10)
    expect(points?.find((point) => point.timeSec === 5)?.value).toBeCloseTo(0.4, 10)
    expect(points?.find((point) => point.timeSec === 10)?.value).toBeCloseTo(0.15, 10)
    expect(points?.find((point) => point.timeSec === 11)).toMatchObject({ id: 'p1', value: 0.2 })
    expect(points?.find((point) => point.timeSec === 13)).toMatchObject({ id: 'p2', value: 0.4, interpolation: 'hold' })
    expect(points?.find((point) => point.timeSec === 14)?.value).toBeCloseTo(0.4, 10)
  })

  test('replaces the points that were at the destination', () => {
    const envelope = volumeEnvelope([{ id: 'old', timeSec: 12, value: 0.9, interpolation: 'linear' }])
    const patch = move([], 1, 5, 10, [envelope])

    expect(patch.automationUpdates[0]?.after.points.map((point) => point.id)).not.toContain('old')
  })

  test('leaves an envelope without points in either range untouched', () => {
    expect(move([], 5, 7, 20, [volumeEnvelope()]).automationUpdates).toEqual([])
    expect(move([], 1, 5, 10, [{ ...volumeEnvelope(), points: [] }]).automationUpdates).toEqual([])
  })

  test('moves a device lane and keeps its identity', () => {
    const device = { ...volumeEnvelope(), parameterId: 'gain', effectInstanceId: 'effect-1' }
    const patch = move([], 1, 5, 10, [device])

    expect(patch.automationUpdates[0]?.identity).toEqual({
      target: { trackId: 'track-1' },
      effectInstanceId: 'effect-1',
      parameterId: 'gain',
    })
  })

  test('ignores envelopes of tracks outside the selection', () => {
    const other = { ...volumeEnvelope(), target: { trackId: 'track-2' } }

    expect(move([], 1, 5, 10, [other]).automationUpdates).toEqual([])
  })
})

describe('timeline range move patch: invariants', () => {
  test('no clips overlap and every created clip has a surviving source across a grid of moves', () => {
    const clips = [
      clip({ id: 'a', startSec: 0, duration: 3 }),
      clip({ id: 'b', startSec: 4, duration: 4, source: source(4) }),
      clip({ id: 'c', startSec: 9, duration: 3 }),
      clip({ id: 'x', trackId: 'track-2', startSec: 1, duration: 10 }),
    ]

    let cases = 0

    for (const startSec of [0, 1, 2.5, 4, 6, 8.5]) {
      for (const length of [1, 3, 5.5]) {
        for (const toStartSec of [0, 1.5, 3, 7, 10, 13]) {
          const patch = move(clips, startSec, startSec + length, toStartSec, [], ['track-1', 'track-2'])
          expectNoOverlap(clips, patch)
          expectCreateSourcesSurvive(clips, patch)
          cases += 1
        }
      }
    }

    expect(cases).toBe(108)
  })
})
