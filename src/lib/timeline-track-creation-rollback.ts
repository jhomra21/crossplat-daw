import type { Track } from '@daw-browser/timeline-core/types'
import { isLocalId, trackCreationIndex } from '@daw-browser/shared'
import type { convexApi, convexClient } from '~/lib/convex'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import type { InsertedTrackDevices } from '~/lib/timeline-repository/types'
import { buildTrackDeleteMutationInput } from '~/lib/track-mutation-args'
import { buildCreatedTrackHistoryEntry } from '~/lib/undo/track-duplicate-entry'
import type { HistoryEntry, HistoryStep } from '~/lib/undo/types'

// Takes back a track an operation created and did not finish, unless the user has changed it or put anything on it meanwhile.
// Resolves whether it is gone. `track` is what the creation returned.
export type RemoveCreatedTrack = (projectId: string, track: Track, devices?: InsertedTrackDevices) => Promise<boolean>

export async function removeCreatedTrack(input: {
  projectId: string
  track: Track
  devices?: InsertedTrackDevices
  userId: string | undefined
  convexClient: typeof convexClient
  convexApi: typeof convexApi
  removeLocalTrack: (trackId: Track['id']) => void
}): Promise<boolean> {
  const { projectId, track, devices = {} } = input

  if (isLocalId('project', projectId)) {
    if (!await createLocalTimelineRepository(projectId).deleteUnusedTrack(track, devices)) return false
  } else {
    if (!input.userId) return false

    const result = await input.convexClient.mutation(
      input.convexApi.tracks.remove,
      buildTrackDeleteMutationInput({ trackId: track.id, unlessUsed: { created: track, inserted: devices } }),
    )

    if (result?.status !== 'deleted') return false
  }

  input.removeLocalTrack(track.id)

  return true
}

// The tracks as the creation left them. The project's own list may not show the new track yet, or may be another project's by now.
export const tracksWithCreated = (tracks: Track[], created: Track, requestedIndex?: number): Track[] => (
  tracks.toSpliced(trackCreationIndex(tracks, created.channelRole, requestedIndex), 0, created)
)

// The same for an import: a track that stays is what its step takes back.
export async function rollBackCreatedTracks(input: {
  projectId: string
  created: readonly Track[]
  // With the created ones in it.
  tracks: Track[]
  step: HistoryStep
  removeCreatedTrack: RemoveCreatedTrack
}) {
  const { projectId, tracks } = input
  const kept: HistoryEntry[] = []

  for (const track of input.created) {
    if (await input.removeCreatedTrack(projectId, track).catch(() => false)) continue
    kept.push(buildCreatedTrackHistoryEntry({ projectId, track, tracks, clips: [] }))
  }

  input.step.commit(kept)
}

export async function applyCreatedTrackInsertion(input: {
  projectId: string
  track: Track
  // What the insertion has put on the track so far, read when it fails.
  devices: () => InsertedTrackDevices
  apply: () => Promise<boolean> | boolean
  removeCreatedTrack: RemoveCreatedTrack
}): Promise<'applied' | 'removed' | 'kept'> {
  if (await Promise.resolve().then(input.apply).catch(() => false)) return 'applied'

  return await input.removeCreatedTrack(input.projectId, input.track, input.devices()).catch(() => false) ? 'removed' : 'kept'
}
