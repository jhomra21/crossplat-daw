import type { Track } from '@daw-browser/timeline-core/types'

// A clip a lane has an element for, and the track it is on now: another one while it is dragged over that track.
export type LaneClip = { readonly clip: Track['clips'][number]; readonly track: Track; readonly lifted: boolean }

const sameEntry = (a: LaneClip | undefined, b: LaneClip) => a?.clip === b.clip && a.track === b.track && a.lifted === b.lifted

// While a clip is dragged the lane keeps its order, because moving an element in the page drops its focus.
const inPreviousOrder = (previous: readonly LaneClip[], next: readonly LaneClip[]) => {
  const byId = new Map(next.map((entry) => [entry.clip.id, entry]))
  const ordered = previous.flatMap(({ clip }) => byId.get(clip.id) ?? [])

  return ordered.length === next.length ? ordered : next
}

export const keepLaneClips = (previous: readonly LaneClip[] | undefined, next: readonly LaneClip[]) => {
  if (!previous) return next
  const ordered = next.some((entry) => entry.lifted) ? inPreviousOrder(previous, next) : next

  return ordered.length === previous.length && ordered.every((entry, index) => sameEntry(previous[index], entry)) ? previous : ordered
}
