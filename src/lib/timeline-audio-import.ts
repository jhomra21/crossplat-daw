import { buildLocalClip, createLocalAudioClip, createUploadedAudioClip, buildClipCreateHistoryEntry } from '~/lib/clip-create'
import { buildClipCreatePayload, isJsonString, isLocalId, isLocalProjectAssetKey, type ClipCreateSnapshot } from '@daw-browser/shared'
import { createAudioAssetKey, getAudioSourceMetadata, type AudioSourceKind, type AudioSourceMetadata } from '~/lib/audio-source'
import { getDefaultClipColor, trackColorForClip } from '~/lib/clip-color'
import type { ClipBuffers } from '~/lib/clip-buffer-cache'
import { createLocalAsset, deleteLocalAsset, LocalAssetWriteError } from '~/lib/local-assets'
import type { OptimisticGrantScope } from '~/lib/optimistic-grant-scope'
import { isSharedOutboxQueuedError } from '~/lib/shared-outbox'
import { publishDurableSharedTimelineOperation } from '~/lib/shared-outbox-publishers'
import {
  buildSharedClipCreateOperation,
  publishSharedTimelineOperation,
} from '~/lib/shared-timeline-operations-api'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { rollBackCreatedTracks, type RemoveCreatedTrack } from '~/lib/timeline-track-creation-rollback'
import { buildCreatedTrackHistoryEntry } from '~/lib/undo/track-duplicate-entry'
import type { HistoryStep } from '~/lib/undo/types'
import { getTrackHistoryRef } from '~/lib/undo/refs'
import type { Clip, Track, TrackId } from '@daw-browser/timeline-core/types'

type UploadToR2 = (
  projectId: string,
  assetKey: string,
  file: File,
  durationSec?: number,
  signal?: AbortSignal,
) => Promise<{ assetKey: string; url: string } | null>

type ImportProjectContext = {
  projectId: () => string | undefined
  userId: () => string | undefined
  bpm: () => number
  tracks: () => Track[]
  isActiveProjectTrack: (projectId: string, trackId: TrackId) => boolean
}

type ImportClipContext = {
  buffers: ClipBuffers
  insertLocalClip: (trackId: TrackId, clip: Clip) => void
  removeLocalClips?: (clipIds: Iterable<string>) => void
  selectClip: (trackId: TrackId, clipId: string) => void
  grantClipWrite?: (clipId: string, scope?: OptimisticGrantScope | null) => void
  onClipCreated?: (clip: Clip<AudioBuffer>) => void
}

type ImportCloudContext = {
  uploadToR2: UploadToR2
}

type AudioImportTransactionContext = {
  project: ImportProjectContext
  clips: ImportClipContext
  cloud: ImportCloudContext
  removeCreatedTrack: RemoveCreatedTrack
  onLocalSaveFailed?: (projectId: string, message: string) => void
}

type AudioSourceClipInput = {
  // The import's undo step. An import that ends in neither a clip nor a track that stays leaves it to the caller to cancel.
  step: HistoryStep
  trackId: TrackId
  startSec: number
  duration: number
  source: {
    durationSec: number
    sampleRate: number
    channelCount: number
  }
  url: string
  name?: string
  assetKey: string
  sourceKind: AudioSourceKind
  autoCreatedTrack?: Track
}

type UploadedFileClipInput = {
  step: HistoryStep
  file: File
  decoded?: AudioBuffer
  source?: AudioSourceMetadata
  track: Track
  startSec: number
  autoCreatedTrack?: Track
  signal?: AbortSignal
  projectId?: string
  isCurrentProject?: () => boolean
}

type AudioImportResult =
  | { status: 'created'; assetId: string; clipId: string }
  | { status: 'queued'; assetId: string; operationId: string }
  | { status: 'skipped' }
  | { status: 'local-save-failed'; message: string }
  | { status: 'failed'; message: string }

export function createAudioImportTransaction(context: AudioImportTransactionContext) {
  const preloadProjectedClip = (projectId: string, trackId: TrackId, clipId: string, sampleUrl?: string) => {
    queueMicrotask(() => {
      if (!context.project.isActiveProjectTrack(projectId, trackId)) return
      void context.clips.buffers.preload(clipId, sampleUrl)
    })
  }

  const createServerClip = async (trackId: TrackId, clip: ClipCreateSnapshot, basisTempoBpm: number) => {
    const projectId = context.project.projectId()
    const userId = context.project.userId()

    if (!projectId || !userId) return null

    const operation = buildSharedClipCreateOperation({
      ...buildClipCreatePayload({ projectId, trackId, clip }),
      basisTempoBpm,
    })

    const result = await publishDurableSharedTimelineOperation({ projectId, userId, operation, throwQueued: true })

    return isJsonString(result) ? result : null
  }

  // Another project may be open once the clip is saved, so `tracks` are the project's when its import started.
  const commitStep = (step: HistoryStep, input: {
    projectId: string
    tracks: Track[]
    trackId: TrackId
    autoCreatedTrack: Track | undefined
    clipId: string
    clip: ClipCreateSnapshot
    basisTempoBpm: number
  }) => {
    const { projectId, tracks, autoCreatedTrack } = input
    const clip = buildClipCreateHistoryEntry({ ...input, trackRef: getTrackHistoryRef(tracks.find((entry) => entry.id === input.trackId)) })

    step.commit([autoCreatedTrack
      ? buildCreatedTrackHistoryEntry({ projectId, track: autoCreatedTrack, tracks, clips: [clip] })
      : clip], input.basisTempoBpm)
  }

  const rollBack = (projectId: string, tracks: Track[], { step, autoCreatedTrack }: Pick<AudioSourceClipInput, 'step' | 'autoCreatedTrack'>) => (
    rollBackCreatedTracks({ projectId, created: autoCreatedTrack ? [autoCreatedTrack] : [], tracks, step, removeCreatedTrack: context.removeCreatedTrack })
  )

  const projectCreatedClip = (input: {
    projectId: string
    tracks: Track[]
    basisTempoBpm: number
    clipId: string
    clip: ClipCreateSnapshot
    source: AudioSourceClipInput
    sampleUrl?: string
  }) => {
    if (context.project.isActiveProjectTrack(input.projectId, input.source.trackId)) {
      context.clips.insertLocalClip(input.source.trackId, buildLocalClip({ id: input.clipId, clip: input.clip }))
      preloadProjectedClip(input.projectId, input.source.trackId, input.clipId, input.sampleUrl)
      context.clips.selectClip(input.source.trackId, input.clipId)
    }

    commitStep(input.source.step, { ...input, trackId: input.source.trackId, autoCreatedTrack: input.source.autoCreatedTrack })
  }

  const createAudioSourceClip = async (input: AudioSourceClipInput) => {
    const projectId = context.project.projectId()
    const userId = context.project.userId()
    const grantScope = projectId && userId ? { projectId, userId } : null
    const clipName = input.name?.trim()?.length ? input.name : 'Sample'

    const sampleUrl = projectId && isLocalId('project', projectId) && isLocalProjectAssetKey(input.assetKey)
      ? undefined
      : input.url

    const basisTempoBpm = context.project.bpm()
    const tracks = context.project.tracks()
    const targetTrack = tracks.find((track) => track.id === input.trackId)

    const clipSnapshot: ClipCreateSnapshot = {
      startSec: input.startSec,
      duration: input.duration,
      name: clipName,
      color: trackColorForClip(targetTrack?.color) ?? getDefaultClipColor({ sourceKind: input.sourceKind }),
      sampleUrl,
      source: input.source,
      sourceAssetKey: input.assetKey,
      sourceKind: input.sourceKind,
    }

    if (projectId && isLocalId('project', projectId)) {
      try {
        const row = await createLocalTimelineRepository(projectId).createClip({
          trackId: input.trackId,
          name: clipName,
          startSec: input.startSec,
          duration: input.duration,
          color: clipSnapshot.color,
          sourceAssetId: isLocalProjectAssetKey(input.assetKey) ? input.assetKey : undefined,
          sourceAssetKey: input.assetKey,
          sourceKind: input.sourceKind,
          sourceDurationSec: input.source.durationSec,
          sourceSampleRate: input.source.sampleRate,
          sourceChannelCount: input.source.channelCount,
          sampleUrl,
        })

        projectCreatedClip({ projectId, tracks, basisTempoBpm, clipId: row.id, clip: { ...clipSnapshot, historyRef: row.historyRef }, source: input, sampleUrl })

        return row.id
      } catch (error) {
        await rollBack(projectId, tracks, input)
        throw error
      }
    }

    if (!projectId) return null
    let createdClipId: string | null

    try {
      createdClipId = await createServerClip(input.trackId, clipSnapshot, basisTempoBpm)

      if (!createdClipId) {
        await rollBack(projectId, tracks, input)

        return null
      }
    } catch (error) {
      if (!isSharedOutboxQueuedError(error)) await rollBack(projectId, tracks, input)

      throw error
    }

    context.clips.grantClipWrite?.(createdClipId, grantScope)

    projectCreatedClip({ projectId, tracks, basisTempoBpm, clipId: createdClipId, clip: clipSnapshot, source: input, sampleUrl })

    return createdClipId
  }

  const createUploadedFileClip = async (input: UploadedFileClipInput): Promise<AudioImportResult> => {
    const sourceMetadata = input.source ?? (input.decoded ? getAudioSourceMetadata(input.decoded) : undefined)

    if (!sourceMetadata) return { status: 'failed', message: 'Audio metadata is required before clip creation.' }
    const projectId = input.projectId ?? context.project.projectId()

    if (!projectId) return { status: 'skipped' }

    const tracks = context.project.tracks()
    const basisTempoBpm = context.project.bpm()

    const assertCurrentProject = () => {
      input.signal?.throwIfAborted()

      if (input.isCurrentProject?.() === false) {
        throw new DOMException('The audio import was canceled.', 'AbortError')
      }
    }

    if (isLocalId('project', projectId)) {
      let asset: Awaited<ReturnType<typeof createLocalAsset>> | undefined

      try {
        assertCurrentProject()
        asset = await createLocalAsset({
          projectId,
          file: input.file,
          signal: input.signal,
          metadata: { ...sourceMetadata, sourceKind: 'upload' },
        })
        assertCurrentProject()
      } catch (error) {
        if (asset && (input.signal?.aborted || input.isCurrentProject?.() === false)) {
          await deleteLocalAsset(projectId, asset.id).catch(() => null)
        }

        if (input.signal?.aborted) {
          await rollBack(projectId, tracks, input)
          throw input.signal.reason ?? new DOMException('The audio import was canceled.', 'AbortError')
        }

        if (input.isCurrentProject?.() === false) {
          await rollBack(projectId, tracks, input)
          throw new DOMException('The audio import was canceled.', 'AbortError')
        }

        const message = error instanceof LocalAssetWriteError
          ? error.message
          : 'Audio could not be saved to local project storage.'

        const guidance = `${message} Free project storage or choose another storage location, then retry the import.`
        context.onLocalSaveFailed?.(projectId, guidance)
        await rollBack(projectId, tracks, input)

        return { status: 'local-save-failed', message: guidance }
      }

      let created: Awaited<ReturnType<typeof createLocalAudioClip>> | undefined

      try {
        assertCurrentProject()
        created = await createLocalAudioClip({
          projectId,
          trackId: input.track.id,
          startSec: input.startSec,
          fileName: input.file.name,
          decoded: input.decoded,
          durationSec: sourceMetadata.durationSec,
          source: sourceMetadata,
          sourceAssetKey: asset.id,
          sourceKind: 'upload',
          insertLocalClip: context.clips.insertLocalClip,
          selectClip: context.clips.selectClip,
          audioBufferCache: context.clips.buffers.writer,
          color: trackColorForClip(input.track.color) ?? getDefaultClipColor({ sourceKind: 'upload' }),
          canProject: () => context.project.isActiveProjectTrack(projectId, input.track.id),
          onClipCreated: context.clips.onClipCreated,
        })
        assertCurrentProject()

        commitStep(input.step, { projectId, tracks, trackId: input.track.id, autoCreatedTrack: input.autoCreatedTrack, clipId: created.clipId, clip: created.clip, basisTempoBpm })

        // A metadata-only import is projected without audio: request its decode, as a projected URL import does.
        if (!input.decoded) preloadProjectedClip(projectId, input.track.id, created.clipId)
      } catch (error) {
        if (created) {
          await createLocalTimelineRepository(projectId).deleteClip(created.clipId).catch(() => undefined)
          context.clips.removeLocalClips?.([created.clipId])
        }

        await deleteLocalAsset(projectId, asset.id).catch(() => null)
        await rollBack(projectId, tracks, input)
        throw error
      }

      return { status: 'created', assetId: asset.id, clipId: created.clipId }
    }

    const userId = context.project.userId()

    if (!userId) return { status: 'skipped' }
    const sourceAssetKey = createAudioAssetKey()

    let created: Awaited<ReturnType<typeof createUploadedAudioClip>>

    try {
      input.signal?.throwIfAborted()
      created = await createUploadedAudioClip({
        projectId,
        userId,
        trackId: input.track.id,
        startSec: input.startSec,
        basisTempoBpm,
        file: input.file,
        decoded: input.decoded,
        durationSec: sourceMetadata.durationSec,
        source: sourceMetadata,
        sourceAssetKey,
        sourceKind: 'upload',
        signal: input.signal,
        createServerClip: async (payload) => {
          assertCurrentProject()

          const result = await publishSharedTimelineOperation(projectId, {
            kind: 'clips.create',
            payload,
          })

          return isJsonString(result) ? result : null
        },
        insertLocalClip: context.clips.insertLocalClip,
        removeLocalClips: context.clips.removeLocalClips,
        selectClip: context.clips.selectClip,
        uploadToR2: context.cloud.uploadToR2,
        audioBufferCache: context.clips.buffers.writer,
        color: trackColorForClip(input.track.color) ?? getDefaultClipColor({ sourceKind: 'upload' }),
        grantClipWrite: context.clips.grantClipWrite,
        grantScope: { projectId, userId },
        canProject: () => context.project.isActiveProjectTrack(projectId, input.track.id),
        canCommit: input.isCurrentProject,
        onClipCreated: context.clips.onClipCreated,
      })

      commitStep(input.step, { projectId, tracks, trackId: input.track.id, autoCreatedTrack: input.autoCreatedTrack, clipId: created.clipId, clip: created.clip, basisTempoBpm })
    } catch (error) {
      if (input.signal?.aborted) {
        await rollBack(projectId, tracks, input)
        throw input.signal.reason ?? new DOMException('The audio import was canceled.', 'AbortError')
      }

      if (isSharedOutboxQueuedError(error)) {
        if (error.operationId) {
          return {
            status: 'queued',
            assetId: sourceAssetKey,
            operationId: error.operationId,
          }
        }
      }

      await rollBack(projectId, tracks, input)

      return { status: 'failed', message: 'Audio could not be uploaded. Please retry the import.' }
    }

    return { status: 'created', assetId: sourceAssetKey, clipId: created.clipId }
  }

  return {
    createAudioSourceClip,
    createUploadedFileClip,
  }
}
