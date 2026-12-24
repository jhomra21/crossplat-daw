import type { RecoveryPayload } from '@daw-browser/control'

type RangeRecoveryAutomation = Extract<RecoveryPayload, { kind: 'timeline.range.delete' }>['data']['automation'][number]

type Envelope = Extract<RangeRecoveryAutomation, { before: { points: unknown } }>['before']

type Point = Envelope['points'][number]

const samePoint = (left: Point, right: Point) => (
  left.id === right.id && left.timeSec === right.timeSec && left.value === right.value && left.interpolation === right.interpolation
)

// Only what the edit changed is stored: the points it removed, at their old positions, and the positions of the points it
// added. Points are matched in order, never by id, which an envelope can repeat.
export const captureRangeRecoveryAutomation = (input: {
  id: string
  before: Envelope
  after: readonly Point[]
  expectedAfterDigest: string
}) => {
  const { points, ...before } = input.before
  const removedPoints: Array<{ index: number; point: Point }> = []
  const addedIndexes: number[] = []
  let from = 0
  let to = 0

  while (from < points.length || to < input.after.length) {
    const left = points[from]
    const right = input.after[to]

    if (left && right && samePoint(left, right)) {
      from++
      to++
    } else if (left && (!right || left.timeSec <= right.timeSec)) {
      removedPoints.push({ index: from, point: left })
      from++
    } else {
      addedIndexes.push(to++)
    }
  }

  return { id: input.id, before, removedPoints, addedIndexes, expectedAfterDigest: input.expectedAfterDigest }
}

// `current` must be the envelope as the edit left it, which `expectedAfterDigest` checks before a restore.
export const restoredRangeRecoveryPoints = (entry: RangeRecoveryAutomation, current: readonly Point[]) => {
  if (!('removedPoints' in entry)) return entry.before.points
  const added = new Set(entry.addedIndexes)
  const kept = current.filter((_, index) => !added.has(index))
  const points: Point[] = []
  let next = 0

  for (const { index, point } of entry.removedPoints) {
    const run = Math.max(0, index - points.length)

    for (const keptPoint of kept.slice(next, next + run)) points.push(keptPoint)
    next += run
    points.push(point)
  }

  return points.concat(kept.slice(next))
}
