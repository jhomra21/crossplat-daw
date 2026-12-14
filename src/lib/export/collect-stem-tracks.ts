import type { RuntimeTrack } from '~/lib/timeline-runtime-types'
import { isRenderableExportTrack } from '~/lib/export/export-settings'
import type { StemExportSelection } from '~/lib/export/export-job-types'

export const collectStemTracks = (input: StemExportSelection & { tracks: RuntimeTrack[] }): RuntimeTrack[] => {
  const matchesMode = (track: RuntimeTrack) => input.stemMode === 'channel-output'
    ? track.channelRole === 'group' || track.channelRole === 'return'
    : isRenderableExportTrack(track)

  if (input.stemSelection === 'all-tracks') return input.tracks.filter(matchesMode)
  const selectedIds = new Set(input.selectedTrackIds)

  return input.tracks.filter((track) => selectedIds.has(track.id) && matchesMode(track))
}
