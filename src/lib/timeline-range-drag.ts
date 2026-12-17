import type { Clip, Track } from '@daw-browser/timeline-core/types'
import type { TimelineRangeSelection } from '~/lib/timeline-range-selection'
import { buildSectionClipFragments } from '~/lib/timeline-section-edit'
import { quantizeSecToGrid } from '~/lib/timeline-utils'

// ClipComponent draws a clip with this id prefix as a ghost: a preview of where material will land, not a clip.
export const RANGE_DRAG_PREVIEW_PREFIX = '__dup_preview:'

export const isPointInRangeSelection = (
  range: TimelineRangeSelection,
  point: { timeSec: number; trackId: Track['id'] | undefined },
) => point.trackId !== undefined
  && range.trackIds.includes(point.trackId)
  && point.timeSec >= range.startSec
  && point.timeSec < range.endSec

// The new start of a range dragged by `deltaSec`: on a grid line when the grid is on, never before zero.
export const rangeDragDestinationSec = (input: {
  range: Pick<TimelineRangeSelection, 'startSec'>
  deltaSec: number
  grid: { enabled: boolean; bpm: number; denominator: number }
}) => {
  const startSec = Math.max(0, input.range.startSec + input.deltaSec)

  return input.grid.enabled ? quantizeSecToGrid(startSec, input.grid.bpm, input.grid.denominator) : startSec
}

export const shiftRangeDragPreviews = (previews: Map<Track['id'], Clip[]>, deltaSec: number) => new Map(
  [...previews].map(([trackId, ghosts]) => [trackId, ghosts.map((ghost) => ({ ...ghost, startSec: ghost.startSec + deltaSec }))]),
)

// A ghost for the part of each clip the range covers, shifted to the destination.
export const createRangeDragPreviews = (input: {
  tracks: Track<AudioBuffer | null>[]
  range: TimelineRangeSelection
  destinationStartSec: number
  bpm: number
}) => {
  const clipsById = new Map(input.tracks.flatMap((track) => track.clips.map((clip) => [clip.id, clip])))
  const previews = new Map<Track['id'], Clip[]>()

  const fragments = buildSectionClipFragments({
    tracks: input.tracks,
    section: { range: input.range, trackIds: input.range.trackIds },
    bpm: input.bpm,
  })

  for (const fragment of fragments) {
    const source = clipsById.get(fragment.sourceClipId)

    if (!source) continue

    const ghost: Clip = {
      ...source,
      ...fragment.clip.timing,
      id: RANGE_DRAG_PREVIEW_PREFIX + source.id,
      startSec: input.destinationStartSec + fragment.startOffsetSec,
      duration: fragment.duration,
      fades: fragment.clip.fades,
    }

    previews.set(fragment.targetTrackId, [...(previews.get(fragment.targetTrackId) ?? []), ghost])
  }

  return previews
}
