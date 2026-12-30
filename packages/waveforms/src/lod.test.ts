import { describe, expect, test } from 'bun:test'
import {
  pointRadiusForPixelsPerSample,
  selectWaveformTier,
} from './lod'

describe('waveform level of detail', () => {
  test('takes the coarsest level with a value for every device pixel', () => {
    const levelAt = (framesPerPixel: number, backingPixelsPerCssPixel = 1) => selectWaveformTier({
      sourceFrameSpan: framesPerPixel * 480,
      cssSegmentWidth: 480 / backingPixelsPerCssPixel,
      backingPixelsPerCssPixel,
      tiers: [1, 2, 4, 8, 16, 32, 64, 128, 256, 512],
    })?.framesPerInterval

    expect(levelAt(100)).toBe(64)
    expect(levelAt(127.9)).toBe(64)
    expect(levelAt(128)).toBe(128)
    expect(levelAt(177, 2)).toBe(128)
    expect(levelAt(511)).toBe(256)
    expect(levelAt(0.4)).toBe(1)
  })

  test('returns continuous point radius only above the point threshold', () => {
    expect(pointRadiusForPixelsPerSample(4)).toBe(0)
    expect(pointRadiusForPixelsPerSample(5)).toBe(0.5)
    expect(pointRadiusForPixelsPerSample(6)).toBe(1)
    expect(pointRadiusForPixelsPerSample(8)).toBe(1)
  })

  test('rejects invalid density inputs', () => {
    expect(selectWaveformTier({
      sourceFrameSpan: 0,
      cssSegmentWidth: 100,
      backingPixelsPerCssPixel: 1,
      tiers: [1],
    })).toBeNull()
    expect(selectWaveformTier({
      sourceFrameSpan: 100,
      cssSegmentWidth: 100,
      backingPixelsPerCssPixel: 1,
      tiers: [],
    })).toBeNull()
  })
})
