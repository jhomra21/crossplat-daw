import type { Track } from '@daw-browser/timeline-core/types'
import { isLocalId } from '@daw-browser/shared'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import type { InsertedTrackDevices } from '~/lib/timeline-repository/types'

type CreatedTrackInsertionInput = {
  projectId: string
  track: Track
  isCurrentProject: () => boolean
  // What the insertion has put on the track so far, read when it fails.
  devices: InsertedTrackDevices
  apply: () => Promise<boolean> | boolean
  removeLocalTrack: (trackId: Track['id']) => void
  removeCloudTrack: (track: Track, devices: InsertedTrackDevices) => Promise<void>
}

export async function applyCreatedTrackInsertion(
  input: CreatedTrackInsertionInput,
): Promise<boolean> {
  let applied = false

  try {
    applied = await input.apply()
  } catch {
    applied = false
  }

  if (applied) return true

  if (isLocalId('project', input.projectId)) {
    const removed = await createLocalTimelineRepository(input.projectId).deleteUnusedTrack(input.track.id, input.devices)

    // Project copies keep track ids, so the project open now can have a track of this id.
    if (removed && input.isCurrentProject()) input.removeLocalTrack(input.track.id)
  } else {
    await input.removeCloudTrack(input.track, input.devices)
  }

  return false
}
