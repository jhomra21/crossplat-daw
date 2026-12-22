import { describe, expect, test } from 'bun:test'

import { calculateAudioLeftResizeTiming, getAudioLeftResizeMinStartSec, getAudioRightResizeMaxEndSec } from '~/lib/audio-left-resize-timing'

const createClip = (input = {}) => ({
  id: 'clip',
  name: 'clip.wav',
  startSec: 0,
  duration: 5,
  sourceDurationSec: 5,
  color: '#fff',
  ...input,
})

describe('calculateAudioLeftResizeTiming', () => {
  test('uses the immutable drag baseline for repeated left trims', () => {
    const baselineClip = createClip()

    const firstMove = calculateAudioLeftResizeTiming({
      baselineClip,
      fixedRightSec: 5,
      newStartSec: 1,
      bufferDurationSec: 5,
      projectBpm: 120,
    })

    const secondMove = calculateAudioLeftResizeTiming({
      baselineClip,
      fixedRightSec: 5,
      newStartSec: 2,
      bufferDurationSec: 5,
      projectBpm: 120,
    })

    expect(firstMove.bufferOffsetSec).toBe(1)
    expect(secondMove.bufferOffsetSec).toBe(2)
    expect(secondMove).toMatchObject({
      startSec: 2,
      duration: 3,
      leftPadSec: 0,
    })
  })

  test('consumes warped leading silence before advancing source offset', () => {
    const timing = calculateAudioLeftResizeTiming({
      baselineClip: createClip({
        audioWarp: { enabled: true, mode: 'repitch', sourceBpm: 120, sourceBeatOffset: 1 },
      }),
      fixedRightSec: 5,
      newStartSec: 0.25,
      bufferDurationSec: 5,
      projectBpm: 120,
    })

    expect(timing.bufferOffsetSec).toBe(0)
    expect(timing.audioWarp?.sourceBeatOffset).toBe(0.5)
  })

  test('clears warped leading silence when trim reaches source beat offset', () => {
    const timing = calculateAudioLeftResizeTiming({
      baselineClip: createClip({
        audioWarp: { enabled: true, mode: 'repitch', sourceBpm: 120, sourceBeatOffset: 1 },
      }),
      fixedRightSec: 5,
      newStartSec: 0.5,
      bufferDurationSec: 5,
      projectBpm: 120,
    })

    expect(timing.bufferOffsetSec).toBe(0)
    expect(timing.audioWarp?.sourceBeatOffset).toBeUndefined()
  })

  test('advances source offset after warped leading silence is exhausted', () => {
    const timing = calculateAudioLeftResizeTiming({
      baselineClip: createClip({
        audioWarp: { enabled: true, mode: 'repitch', sourceBpm: 120, sourceBeatOffset: 1 },
      }),
      fixedRightSec: 5,
      newStartSec: 0.75,
      bufferDurationSec: 5,
      projectBpm: 120,
    })

    expect(timing.bufferOffsetSec).toBe(0.25)
    expect(timing.audioWarp?.sourceBeatOffset).toBeUndefined()
  })

  test('restores trimmed audio down to source offset 0 without growing the left pad', () => {
    const baselineClip = createClip({ startSec: 3, duration: 2, bufferOffsetSec: 1, sourceDurationSec: 6 })
    const bound = getAudioLeftResizeMinStartSec({ baselineClip, bufferDurationSec: 6, projectBpm: 120 })

    const timing = calculateAudioLeftResizeTiming({
      baselineClip,
      fixedRightSec: 5,
      newStartSec: bound,
      bufferDurationSec: 6,
      projectBpm: 120,
    })

    expect(bound).toBe(2)
    expect(timing).toMatchObject({ startSec: 2, duration: 3, bufferOffsetSec: 0, leftPadSec: 0 })
  })

  test('keeps a stored left pad when the left edge reaches the audio start', () => {
    const baselineClip = createClip({ startSec: 2, duration: 3, leftPadSec: 0.5, bufferOffsetSec: 1, sourceDurationSec: 6 })
    const bound = getAudioLeftResizeMinStartSec({ baselineClip, bufferDurationSec: 6, projectBpm: 120 })

    const timing = calculateAudioLeftResizeTiming({
      baselineClip,
      fixedRightSec: 5,
      newStartSec: bound,
      bufferDurationSec: 6,
      projectBpm: 120,
    })

    expect(bound).toBe(1)
    expect(timing).toMatchObject({ startSec: 1, bufferOffsetSec: 0, leftPadSec: 0.5 })
  })

  test('never lets a clip that already starts at its audio move further left', () => {
    expect(getAudioLeftResizeMinStartSec({ baselineClip: createClip({ startSec: 0.4 }), bufferDurationSec: 5, projectBpm: 120 })).toBe(0.4)
    expect(getAudioLeftResizeMinStartSec({ baselineClip: createClip({ startSec: 1, leftPadSec: 0.5 }), bufferDurationSec: 5, projectBpm: 120 })).toBe(1)
  })

  test('maps the audio start through a warp when the clip is trimmed', () => {
    const baselineClip = createClip({
      startSec: 4,
      duration: 2,
      bufferOffsetSec: 1,
      sourceDurationSec: 8,
      audioWarp: { enabled: true, mode: 'repitch', sourceBpm: 60 },
    })

    // At 120 bpm over a 60 bpm source one source second plays in half a timeline second.
    expect(getAudioLeftResizeMinStartSec({ baselineClip, bufferDurationSec: 8, projectBpm: 120 })).toBeCloseTo(3.5, 9)
  })
})

describe('getAudioRightResizeMaxEndSec', () => {
  test('stops at the end of the source from the trimmed offset', () => {
    const baselineClip = createClip({ startSec: 10, duration: 3, bufferOffsetSec: 2, sourceDurationSec: 20 })

    expect(getAudioRightResizeMaxEndSec({ baselineClip, bufferDurationSec: 20, projectBpm: 120 })).toBe(28)
  })

  test('maps the source end through warp', () => {
    const baselineClip = createClip({
      startSec: 0,
      duration: 4,
      sourceDurationSec: 10,
      audioWarp: { enabled: true, mode: 'repitch', sourceBpm: 60 },
    })

    expect(getAudioRightResizeMaxEndSec({ baselineClip, bufferDurationSec: 10, projectBpm: 120 })).toBe(5)
  })

  test('never pulls a clip already past its source back', () => {
    const baselineClip = createClip({ startSec: 0, duration: 8, sourceDurationSec: 5 })

    expect(getAudioRightResizeMaxEndSec({ baselineClip, bufferDurationSec: 5, projectBpm: 120 })).toBe(8)
  })
})
