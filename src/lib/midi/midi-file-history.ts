import type { ClipCreateSnapshot } from '@daw-browser/shared'
import type { Track } from '@daw-browser/timeline-core/types'
import { buildClipCreateHistoryEntry } from '~/lib/clip-create'
import { getTrackHistoryRef } from '~/lib/undo/refs'
import { buildCreatedTrackHistoryEntry } from '~/lib/undo/track-duplicate-entry'
import type { HistoryEntry } from '~/lib/undo/types'

// What one file import did: a track with its clips for each one it created, and a clip-create for each clip on the lane that was there.
export const buildMidiFileImportSteps = (input: {
  projectId: string
  // The tracks as they are after the import, so a created track's index is its place in this list.
  tracks: Track[]
  created: readonly Track[]
  items: readonly { trackId: Track['id']; clipId: string; clip: ClipCreateSnapshot }[]
}): HistoryEntry[] => {
  const { projectId, tracks } = input

  const clipsOf = (trackId: Track['id']) => input.items.filter((item) => item.trackId === trackId).map((item) => (
    buildClipCreateHistoryEntry({ ...item, projectId, trackRef: getTrackHistoryRef(tracks.find((track) => track.id === trackId)) })
  ))

  const createdIds = new Set(input.created.map((track) => track.id))
  const lanes = new Set(input.items.flatMap((item) => createdIds.has(item.trackId) ? [] : [item.trackId]))

  return [
    ...[...lanes].flatMap(clipsOf),
    ...input.created.map((track) => buildCreatedTrackHistoryEntry({ projectId, track, tracks, clips: clipsOf(track.id) })),
  ]
}
