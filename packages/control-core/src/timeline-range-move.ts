import { valueAtAutomationTime } from '@daw-browser/shared'
import type { ControlActionV1 } from '@daw-browser/control'
import {
  boundaryPoint,
  buildTimelineRangeDeletePatchV1,
  clipEndSec,
  interpolationAtBoundary,
  same,
  splitSnapshotClip,
  type RangeEditSnapshot,
  type SnapshotAutomation,
  type SnapshotClip,
  type TimelineRangeDeletePatchV1,
} from './timeline-range-delete'

type Span = readonly [startSec: number, endSec: number]

// Spans shorter than this are float residue of a split, not material.
const MIN_SPAN_SEC = 1e-9

const slice = (
  clip: SnapshotClip,
  fromSec: number,
  toSec: number,
  tempoBpm: number,
  rightFadeMode: 'fragment' | 'trim',
): SnapshotClip => {
  const right = fromSec > clip.startSec ? splitSnapshotClip(clip, fromSec, tempoBpm, rightFadeMode)?.right : undefined
  const head = right ? { ...clip, ...right } : clip
  const left = toSec < clipEndSec(clip) ? splitSnapshotClip(head, toSec, tempoBpm)?.left : undefined

  return left ? { ...head, ...left } : head
}

const freeSpans = (fromSec: number, toSec: number, holes: readonly Span[]) => {
  const free: Span[] = []
  let cursor = fromSec

  for (const [holeStart, holeEnd] of holes) {
    if (holeEnd <= cursor) continue

    if (holeStart >= toSec) break

    if (holeStart > cursor) free.push([cursor, holeStart])
    cursor = Math.max(cursor, holeEnd)
  }

  if (cursor < toSec) free.push([cursor, toSec])

  return free.filter(([spanStart, spanEnd]) => spanEnd - spanStart > MIN_SPAN_SEC)
}

const byTime = (left: SnapshotAutomation['points'][number], right: SnapshotAutomation['points'][number]) => (
  left.timeSec - right.timeSec || left.id.localeCompare(right.id)
)

const moveEnvelope = (
  envelope: SnapshotAutomation,
  startSec: number,
  endSec: number,
  toStartSec: number,
): SnapshotAutomation | undefined => {
  const { points, parameterId } = envelope
  const toEndSec = toStartSec + endSec - startSec
  const touches = (fromSec: number, toSec: number) => points.some((point) => point.timeSec >= fromSec && point.timeSec <= toSec)

  if (!touches(startSec, endSec) && !touches(toStartSec, toEndSec)) return undefined
  const fallback = points[0]?.value ?? 0
  const at = (timeSec: number) => valueAtAutomationTime(points, timeSec, fallback)

  const moved = [
    boundaryPoint(`${parameterId}:move-start:${toStartSec}`, toStartSec, at(startSec), interpolationAtBoundary(points, startSec)),
    ...points
      .filter((point) => point.timeSec > startSec && point.timeSec < endSec)
      .map((point) => ({ ...point, timeSec: point.timeSec + toStartSec - startSec })),
    boundaryPoint(`${parameterId}:move-end:${toEndSec}`, toEndSec, at(endSec), interpolationAtBoundary(points, endSec)),
  ]

  // The source keeps its boundary values so the curve bridges the hole, like a range delete.
  const remaining = [
    ...points.filter((point) => point.timeSec < startSec || point.timeSec > endSec),
    boundaryPoint(`${parameterId}:move-from-start:${startSec}`, startSec, at(startSec), interpolationAtBoundary(points, startSec)),
    boundaryPoint(`${parameterId}:move-from-end:${endSec}`, endSec, at(endSec), interpolationAtBoundary(points, endSec)),
  ].filter((point) => point.timeSec < toStartSec || point.timeSec > toEndSec)

  return { ...envelope, points: [...remaining, ...moved].sort(byTime) }
}

/**
 * Moves the material of a time range on the same tracks. Clips are cut at the range edges, the lifted
 * pieces are placed at the destination, and the whole destination span replaces what it lands on,
 * under the gaps of the range too. A clip keeps its id on its earliest surviving piece, so a clip wholly inside
 * the range is an update of the same clip. Every created clip names a surviving source clip.
 */
export const buildTimelineRangeMovePatchV1 = (
  snapshot: RangeEditSnapshot,
  trackIds: readonly string[],
  startSec: number,
  rangeEndSec: number,
  toStartSec: number,
  actionIndex: number,
): TimelineRangeDeletePatchV1 => {
  const selected = new Set(trackIds)

  const patch: TimelineRangeDeletePatchV1 = {
    trackIds: [...selected].sort(),
    clipDeletes: [],
    clipUpdates: [],
    clipCreates: [],
    automationUpdates: [],
  }

  const deltaSec = toStartSec - startSec

  if (rangeEndSec <= startSec) return patch
  const { tempoBpm } = snapshot.project
  const clipsByTrack = new Map<string, SnapshotClip[]>()

  for (const clip of snapshot.clips) {
    if (selected.has(clip.trackId)) clipsByTrack.set(clip.trackId, [...clipsByTrack.get(clip.trackId) ?? [], clip])
  }

  let fragmentIndex = 0

  for (const clips of clipsByTrack.values()) {
    const lifted = new Map<string, SnapshotClip>()

    for (const clip of clips) {
      if (clip.startSec >= rangeEndSec || clipEndSec(clip) <= startSec) continue

      const piece = slice(clip, Math.max(clip.startSec, startSec), Math.min(clipEndSec(clip), rangeEndSec), tempoBpm, 'fragment')

      if (piece.duration > MIN_SPAN_SEC) lifted.set(clip.id, { ...piece, startSec: piece.startSec + deltaSec })
    }

    // The moved range is one block of time: its whole span at the destination is replaced, under its gaps too.
    const holes: Span[] = [[toStartSec, toStartSec + rangeEndSec - startSec]]

    for (const clip of clips) {
      const liftedPiece = lifted.get(clip.id)

      const remainders: Span[] = liftedPiece
        ? [[clip.startSec, Math.min(startSec, clipEndSec(clip))], [Math.max(rangeEndSec, clip.startSec), clipEndSec(clip)]]
        : [[clip.startSec, clipEndSec(clip)]]

      const survivors = [
        ...liftedPiece ? [liftedPiece] : [],
        ...remainders.flatMap(([fromSec, toSec]) => (
          freeSpans(fromSec, toSec, holes).map(([spanStart, spanEnd]) => slice(clip, spanStart, spanEnd, tempoBpm, 'trim'))
        )),
      ].sort((left, right) => left.startSec - right.startSec)

      const [keeper, ...fragments] = survivors

      if (!keeper) {
        patch.clipDeletes.push({ clipId: clip.id, before: clip })
        continue
      }

      if (!same(keeper, clip)) patch.clipUpdates.push({ clipId: clip.id, before: clip, after: keeper })

      for (const fragment of fragments) {
        const placeholderId = `control:clip:range:${actionIndex}:${fragmentIndex++}`

        patch.clipCreates.push({ placeholderId, sourceClipId: clip.id, after: { ...fragment, id: placeholderId } })
      }
    }
  }

  for (const envelope of snapshot.automation) {
    if (deltaSec === 0 || !('trackId' in envelope.target) || !selected.has(envelope.target.trackId)) continue

    const after = moveEnvelope(envelope, startSec, rangeEndSec, toStartSec)

    if (after && !same(envelope, after)) {
      patch.automationUpdates.push({
        identity: { target: envelope.target, effectInstanceId: envelope.effectInstanceId, parameterId: envelope.parameterId },
        before: envelope,
        after,
      })
    }
  }

  return patch
}

type RangeEditAction = Extract<ControlActionV1, { kind: 'timeline.range.delete' | 'timeline.range.move' }>

export const isTimelineRangeEditAction = (action: ControlActionV1): action is RangeEditAction => (
  action.kind === 'timeline.range.delete' || action.kind === 'timeline.range.move'
)

export const buildTimelineRangeEditPatchV1 = (
  snapshot: RangeEditSnapshot,
  trackIds: readonly string[],
  action: RangeEditAction,
  actionIndex: number,
) => action.kind === 'timeline.range.delete'
  ? buildTimelineRangeDeletePatchV1(snapshot, trackIds, action.startSec, action.endSec, actionIndex)
  : buildTimelineRangeMovePatchV1(snapshot, trackIds, action.startSec, action.endSec, action.toStartSec, actionIndex)

/** The time range a range edit recovery covers: for a move, the hull of source and destination. */
export const timelineRangeEditBoundsV1 = (action: RangeEditAction) => action.kind === 'timeline.range.delete'
  ? { startSec: action.startSec, endSec: action.endSec }
  : {
    startSec: Math.min(action.startSec, action.toStartSec),
    endSec: Math.max(action.endSec, action.toStartSec + action.endSec - action.startSec),
  }

/**
 * Whether the edit destroys persisted material. A delete does when it touches a persisted clip or
 * envelope. A move only relocates its own material, so it does when persisted clip time or
 * automation points outside the source range are lost to the destination span, gaps included.
 */
export const timelineRangeEditDestroysPersistedV1 = (
  patch: TimelineRangeDeletePatchV1,
  action: RangeEditAction,
  isPersisted: { clip: (clipId: string) => boolean; automation: (entry: SnapshotAutomation) => boolean },
) => {
  if (action.kind === 'timeline.range.delete') {
    return patch.clipDeletes.some((entry) => isPersisted.clip(entry.clipId))
      || patch.clipUpdates.some((entry) => isPersisted.clip(entry.clipId))
      || patch.automationUpdates.some((update) => isPersisted.automation(update.before))
  }

  const sum = (clips: Array<{ duration: number }>) => clips.reduce((total, clip) => total + clip.duration, 0)

  const lostSec = sum(patch.clipDeletes.filter((entry) => isPersisted.clip(entry.clipId)).map((entry) => entry.before))
    + sum(patch.clipUpdates.filter((entry) => isPersisted.clip(entry.clipId)).map((entry) => entry.before))
    - sum(patch.clipUpdates.filter((entry) => isPersisted.clip(entry.clipId)).map((entry) => entry.after))
    - sum(patch.clipCreates.filter((entry) => isPersisted.clip(entry.sourceClipId)).map((entry) => entry.after))

  const lostPoints = patch.automationUpdates.some((update) => {
    if (!isPersisted.automation(update.before)) return false
    const keptIds = new Set(update.after.points.map((point) => point.id))

    return update.before.points.some((point) => (
      (point.timeSec < action.startSec || point.timeSec > action.endSec) && !keptIds.has(point.id)
    ))
  })

  return lostSec > MIN_SPAN_SEC || lostPoints
}
