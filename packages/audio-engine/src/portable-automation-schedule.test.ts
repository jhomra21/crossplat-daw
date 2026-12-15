import { expect, test } from 'bun:test'
import { automationTargetKey, type AutomationEnvelope } from '@daw-browser/shared'
import { compilePortableAutomationEvents } from './portable-automation-schedule'

const sampleRateHz = 48_000
const target = { kind: 'track', trackId: 'track' } as const

const lane: AutomationEnvelope = {
  id: 'pan-lane',
  projectId: 'project',
  target,
  targetKey: automationTargetKey(target, 'pan'),
  parameterId: 'pan',
  enabled: true,
  points: [
    { id: 'a', timeSec: 0, value: -1, interpolation: 'linear' },
    { id: 'b', timeSec: 4, value: 1, interpolation: 'linear' },
    { id: 'c', timeSec: 8, value: -1, interpolation: 'linear' },
  ],
  updatedAt: 1,
}

// A loop that wraps to 4 s starts its window a float rounding short of the point at 4 s.
test('a window that starts a float rounding short of a point does not ramp across less than a frame', () => {
  const events = compilePortableAutomationEvents([lane], { playheadSec: 4 - 4e-15, startLimitSec: 4 - 4e-15, endLimitSec: 12, sampleRateHz }, new Map())

  const spans = events.flatMap(({ timelineSec, payload }) => payload.type === 'parameter-ramp' ? [(payload.endTimelineSec - timelineSec) * sampleRateHz] : [])

  expect(spans.length).toBeGreaterThan(0)
  expect(spans.every((frames) => frames >= 1)).toBe(true)
})
