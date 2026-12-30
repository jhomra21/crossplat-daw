import { createEffect, createMemo, type Accessor } from 'solid-js'
import type { FunctionReturnType } from 'convex/server'

import type { ClipMediaCache } from '~/lib/clip-buffer-cache'
import type { convexApi } from '~/lib/convex'
import {
  resolveTimelineTracks,
  reuseResolvedTracks,
  withDraftClips,
  withPreviewClips,
  type ClipTimelinePatch,
  type PendingTrackEntry,
} from '~/lib/resolve-timeline-tracks'
import type { TimelineSnapshot } from '~/lib/timeline-repository/types'
import { createTimelineTrackIndex, type TimelineTrackIndex } from '@daw-browser/timeline-core/track-index'
import type { PendingTrackMixState } from '~/lib/timeline-mixer-pending'
import type { LocalMixMap } from '~/lib/timeline-storage'
import type { Track, TrackRouting, TrackSend } from '@daw-browser/timeline-core/types'
import type { RuntimeClip, RuntimeTrack } from '~/lib/timeline-runtime-types'

type FullTimelineView = FunctionReturnType<typeof convexApi.timeline.fullView>

type PendingClipCreate = { trackId: Track['id']; clip: RuntimeClip }

type ServerTrackState = {
  serverVolumes: Map<Track['id'], number>
  serverPans?: Map<Track['id'], number>
  serverMuted: Map<Track['id'], boolean>
  serverSoloed: Map<Track['id'], boolean>
  serverRouting: Map<Track['id'], TrackRouting & { sends: TrackSend[] }>
} | null

type UseTimelineResolvedModelOptions = {
  projectId: Accessor<string | undefined>
  fullViewData: Accessor<FullTimelineView | undefined>
  localSnapshot: Accessor<TimelineSnapshot | null>
  syncMix: Accessor<boolean>
  writableTrackIds: Accessor<Set<Track['id']>>
  serverTrackState: Accessor<ServerTrackState>
  localMixByTrackId: Accessor<LocalMixMap>
  pendingSharedTrackVolumes: Accessor<Map<Track['id'], number>>
  pendingSharedTrackPans: Accessor<Map<Track['id'], number>>
  pendingSharedTrackRouting: Accessor<Map<Track['id'], TrackRouting & { sends: TrackSend[] }>>
  pendingSharedTrackMix: Accessor<Map<Track['id'], PendingTrackMixState>>
  projection: {
    pendingTrackEntriesById: Accessor<Map<Track['id'], PendingTrackEntry>>
    removedTrackIds: Accessor<Set<Track['id']>>
    pendingTrackLocksById: Accessor<Map<Track['id'], string | null>>
    pendingClipCreatesById: Accessor<Map<string, PendingClipCreate>>
    removedClipIds: Accessor<Set<string>>
    committedClipEditsById: Accessor<Map<string, ClipTimelinePatch>>
    draftClipEditsById: Accessor<Map<string, ClipTimelinePatch>>
    previewClipsByTrackId: Accessor<Map<Track['id'], RuntimeClip[]>>
  }
  identity: {
    trackHistoryRefsById: Accessor<Map<Track['id'], string>>
    trackNamesByHistoryRef: Accessor<Map<string, string>>
    clipHistoryRefsById: Accessor<Map<string, string>>
    rememberTrackProjection: (track: Pick<Track, 'id' | 'historyRef' | 'name'> | null | undefined) => void
    rememberClipHistoryRef: (clip: Pick<Track['clips'][number], 'id' | 'historyRef'> | null | undefined) => void
  }
  buffers: ClipMediaCache
  bufferVersion: Accessor<number>
}

type UseTimelineResolvedModelReturn = {
  resolvedTracks: Accessor<RuntimeTrack[]>
  placementTracks: Accessor<RuntimeTrack[]>
  renderTracks: Accessor<RuntimeTrack[]>
  draggedFrom: Accessor<ReadonlyMap<string, Track['id']>>
  trackLookup: Accessor<TimelineTrackIndex<AudioBuffer>>
}

export function useTimelineResolvedModel(
  options: UseTimelineResolvedModelOptions,
): UseTimelineResolvedModelReturn {
  function resolveTracks(): RuntimeTrack[] {
    options.bufferVersion()

    return resolveTimelineTracks({
      projectId: options.projectId(),
      server: {
        data: options.fullViewData(),
        localSnapshot: options.localSnapshot(),
        trackState: options.serverTrackState(),
      },
      client: {
        mix: {
          syncMix: options.syncMix(),
          writableTrackIds: options.writableTrackIds(),
          localByTrackId: options.localMixByTrackId(),
          pendingSharedTrackVolumes: options.pendingSharedTrackVolumes(),
          pendingSharedTrackPans: options.pendingSharedTrackPans(),
          pendingSharedTrackRouting: options.pendingSharedTrackRouting(),
          pendingSharedMixByTrackId: options.pendingSharedTrackMix(),
        },
        tracks: {
          pendingEntriesById: options.projection.pendingTrackEntriesById(),
          removedIds: options.projection.removedTrackIds(),
          pendingLocksById: options.projection.pendingTrackLocksById(),
          historyRefsById: options.identity.trackHistoryRefsById(),
          namesByHistoryRef: options.identity.trackNamesByHistoryRef(),
        },
        clips: {
          pendingCreatesById: options.projection.pendingClipCreatesById(),
          removedIds: options.projection.removedClipIds(),
          committedEditsById: options.projection.committedClipEditsById(),
          historyRefsById: options.identity.clipHistoryRefsById(),
        },
      },
      buffers: options.buffers,
    })
  }

  // Each resolve rebuilds every track and clip; reusing the unchanged ones keeps the lanes keyed on them mounted.
  const resolvedTracks = createMemo<RuntimeTrack[]>((previous = []) => reuseResolvedTracks(previous, resolveTracks()))

  const placementTracks = createMemo<RuntimeTrack[]>((previous = []) => {
    const draftClipEditsById = options.projection.draftClipEditsById()

    if (draftClipEditsById.size === 0) return resolvedTracks()

    return reuseResolvedTracks(previous, withDraftClips(resolvedTracks(), draftClipEditsById))
  })

  // The clips being dragged and the track each came from.
  const draggedFrom = createMemo<ReadonlyMap<string, Track['id']>>(() => {
    const edits = options.projection.draftClipEditsById()
    const from = new Map<string, Track['id']>()

    if (edits.size === 0) return from

    for (const track of resolvedTracks()) {
      for (const clip of track.clips) {
        if (edits.get(clip.id)?.trackId !== undefined) from.set(clip.id, track.id)
      }
    }

    return from
  }, { equals: (a, b) => a.size === b.size && [...a].every(([clipId, trackId]) => b.get(clipId) === trackId) })

  const renderTracks = createMemo<RuntimeTrack[]>((previous = []) => {
    const previewClipsByTrackId = options.projection.previewClipsByTrackId()

    if (previewClipsByTrackId.size === 0) return placementTracks()
    // A preview's media can arrive while it shows.
    options.bufferVersion()

    return reuseResolvedTracks(previous, withPreviewClips(placementTracks(), previewClipsByTrackId, options.projectId(), options.buffers))
  })

  const trackLookup = createMemo(() => createTimelineTrackIndex(renderTracks()))

  createEffect(
    () => resolvedTracks(),
    (tracks) => {
      for (const track of tracks) {
        options.identity.rememberTrackProjection(track)

        for (const clip of track.clips) {
          options.identity.rememberClipHistoryRef(clip)
        }
      }
    },
  )

  return {
    resolvedTracks,
    placementTracks,
    renderTracks,
    draggedFrom,
    trackLookup,
  }
}
