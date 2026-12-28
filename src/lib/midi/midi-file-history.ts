import type { ClipCreateSnapshot } from '@daw-browser/shared'
import type { Track } from '@daw-browser/timeline-core/types'
import { buildClipCreateHistoryEntry } from '~/lib/clip-create'
import { buildTrackClipCreateHistoryEntry } from '~/lib/undo/builders'
import { getTrackHistoryRef } from '~/lib/undo/refs'
import type { HistoryEntry } from '~/lib/undo/types'

// One undo step for a whole file import. A track the import created enters through its first clip as a
// track-clip-create (undo removes the track and everything on it); every other clip is a clip-create.
export const buildMidiFileImportHistoryEntry = (input: {
  projectId: string
  // The tracks as they are after the import, so a created track's index is its place in this list.
  tracks: Track[]
  newTrackIds: ReadonlySet<Track['id']>
  items: { trackId: Track['id']; clipId: string; clip: ClipCreateSnapshot }[]
  // The tempo a cloud write used, so replay can convert the clips' seconds if the project tempo has moved since.
  basisTempoBpm?: number
}): HistoryEntry => {
  const entered = new Set<Track['id']>()
  const importedClipIds = new Set(input.items.map((item) => item.clipId))

  const entries = input.items.map((item): HistoryEntry => {
    const track = input.tracks.find((entry) => entry.id === item.trackId)

    // Undoing a created track would take along a clip the user has already put on it, so then only the imported clips are undone.
    if (track && input.newTrackIds.has(item.trackId) && !entered.has(item.trackId) && track.clips.every((clip) => importedClipIds.has(clip.id))) {
      entered.add(item.trackId)

      return buildTrackClipCreateHistoryEntry({ projectId: input.projectId, track, tracks: input.tracks, clipId: item.clipId, clip: item.clip })
    }

    return buildClipCreateHistoryEntry({
      projectId: input.projectId,
      trackId: item.trackId,
      trackRef: getTrackHistoryRef(track),
      clipId: item.clipId,
      clip: item.clip,
    })
  })

  const [only] = entries

  return only && entries.length === 1
    ? { ...only, basisTempoBpm: input.basisTempoBpm }
    : { type: 'section-edit', projectId: input.projectId, basisTempoBpm: input.basisTempoBpm, data: { entries } }
}
