import type { Clip } from '@daw-browser/timeline-core/types'

type ClipMediaStatus = NonNullable<Clip['mediaStatus']>

export type EnsureClipBuffer = (
  clipId: string,
  sampleUrl?: string,
  signal?: AbortSignal,
  sourceAssetKey?: string,
  sourceSampleRate?: number,
) => Promise<void>

type ClipBufferCache = {
  readonly size: number
  getBuffer: (clipId: string) => AudioBuffer | undefined
  hasBuffer: (clipId: string) => boolean
  // Media is usable from its file even when no decoded buffer is retained.
  hasMedia: (clipId: string) => boolean
  markMediaReady: (clipIds: Iterable<string>) => void
  storeBuffer: (clipId: string, buffer: AudioBuffer) => void
  storeBuffers: (entries: Iterable<readonly [string, AudioBuffer]>) => void
  storeSharedBuffer: (clipIds: Iterable<string>, buffer: AudioBuffer) => void
  removeBuffer: (clipId: string) => void
  clear: () => void
}

export type ClipBufferWriter = Pick<ClipBufferCache, 'storeBuffer' | 'storeBuffers' | 'removeBuffer'>

export type ClipMediaCache = {
  getBuffer: (clipId: string) => AudioBuffer | undefined
  hasMedia: (clipId: string) => boolean
  getMediaStatus: (clipId: string) => ClipMediaStatus | undefined
}

export type ClipBuffers = ClipMediaCache & {
  writer: ClipBufferWriter
  preload: EnsureClipBuffer
}

type ClipMediaStatusCache = {
  get: (clipId: string) => ClipMediaStatus | undefined
  set: (clipId: string, status: ClipMediaStatus) => void
  delete: (clipId: string) => boolean
  clear: () => void
  readonly size: number
}

export function createClipBufferCache(input: {
  mediaStatus: ClipMediaStatusCache
  onChange: () => void
  // False when playback reads the file: a stored buffer then only marks its clip ready and is not kept.
  retainBuffers: boolean
}): ClipBufferCache {
  const buffers = new Map<string, AudioBuffer>()
  const readyMedia = new Set<string>()

  const clearMediaStatus = (clipId: string) => input.mediaStatus.delete(clipId)

  const notifyIfChanged = (didChange: boolean) => {
    if (didChange) input.onChange()
  }

  const markReady = (clipIds: Iterable<string>) => {
    let didChange = false

    for (const clipId of clipIds) {
      didChange = clearMediaStatus(clipId) || !readyMedia.has(clipId) || didChange
      readyMedia.add(clipId)
    }

    return didChange
  }

  const setEntries = (entries: Iterable<readonly [string, AudioBuffer]>) => {
    if (!input.retainBuffers) {
      notifyIfChanged(markReady(Array.from(entries, ([clipId]) => clipId)))

      return
    }

    let didChange = false

    for (const [clipId, buffer] of entries) {
      didChange = clearMediaStatus(clipId) || buffers.get(clipId) !== buffer || didChange
      buffers.set(clipId, buffer)
    }

    notifyIfChanged(didChange)
  }

  return {
    get size() {
      return buffers.size
    },
    getBuffer: (clipId) => buffers.get(clipId),
    hasBuffer: (clipId) => buffers.has(clipId),
    hasMedia: (clipId) => buffers.has(clipId) || readyMedia.has(clipId),
    markMediaReady: (clipIds) => {
      notifyIfChanged(markReady(clipIds))
    },
    storeBuffer: (clipId, buffer) => {
      setEntries([[clipId, buffer]])
    },
    storeBuffers: (entries) => {
      setEntries(entries)
    },
    storeSharedBuffer: (clipIds, buffer) => {
      setEntries(Array.from(clipIds, (clipId): readonly [string, AudioBuffer] => [clipId, buffer]))
    },
    removeBuffer: (clipId) => {
      const hadMediaStatus = input.mediaStatus.delete(clipId)
      notifyIfChanged(buffers.delete(clipId) || readyMedia.delete(clipId) || hadMediaStatus)
    },
    clear: () => {
      const hadMedia = buffers.size > 0 || readyMedia.size > 0
      const hadMediaStatus = input.mediaStatus.size > 0

      if (!hadMedia && !hadMediaStatus) return
      buffers.clear()
      readyMedia.clear()
      input.mediaStatus.clear()
      notifyIfChanged(true)
    },
  }
}
