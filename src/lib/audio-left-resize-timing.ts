import { DEFAULT_BPM } from '@daw-browser/timeline-core/project-defaults'
import { normalizeSourceBeatOffsetValue } from '@daw-browser/shared'
import { getAudioClipTimeMap, type AudioClipTimeMap } from '@daw-browser/timeline-core/audio-clip-time-map'
import type { AudioWarp, Clip } from '@daw-browser/timeline-core/types'

type AudioTimelineTrimOffsets = {
  leftPadSec: number
  bufferOffsetSec: number
  audioWarp?: AudioWarp
}

type AudioLeftResizeTiming = {
  startSec: number
  duration: number
  leftPadSec: number
  bufferOffsetSec: number
  audioWarp?: AudioWarp
}

const getResizeAudioClipTimeMap = (input: {
  clip: Pick<Clip, 'startSec' | 'duration' | 'leftPadSec' | 'bufferOffsetSec' | 'sourceDurationSec' | 'audioWarp'>
  bufferDurationSec: number
  projectBpm: number
}) => getAudioClipTimeMap({
  clip: input.clip,
  bufferDurationSec: input.bufferDurationSec,
  projectBpm: input.projectBpm,
  rangeStartSec: input.clip.startSec,
  rangeEndSec: input.clip.startSec + input.clip.duration,
})

const getSourceOffsetAfterTimelineTrim = (input: {
  clip: Pick<Clip, 'startSec' | 'leftPadSec' | 'bufferOffsetSec'>
  bufferDurationSec: number
  timelineTrimSec: number
  map: AudioClipTimeMap | null
}) => {
  const map = input.map

  if (!map) return Math.max(0, (input.clip.bufferOffsetSec ?? 0) + input.timelineTrimSec)
  const audioStartSec = input.clip.startSec + Math.max(0, input.clip.leftPadSec ?? 0)
  const oldTimelineSec = Math.max(map.timelineStartSec, audioStartSec)
  const newTimelineSec = Math.min(map.timelineEndSec, oldTimelineSec + input.timelineTrimSec)

  return Math.max(0, Math.min(input.bufferDurationSec, map.timelineToSourceSec(newTimelineSec)))
}

const consumeWarpLeadingSilence = (input: {
  audioWarp: AudioWarp | undefined
  projectBpm: number
  timelineTrimSec: number
}) => {
  const audioWarp = input.audioWarp
  const sourceBeatOffset = audioWarp?.enabled === true ? Math.max(0, audioWarp.sourceBeatOffset ?? 0) : 0

  if (!audioWarp || sourceBeatOffset <= 0) {
    return {
      audioWarp,
      consumedTimelineSec: 0,
      changed: false,
    }
  }

  const projectSecondsPerBeat = 60 / Math.max(1e-6, input.projectBpm || DEFAULT_BPM)
  const consumedBeats = Math.min(sourceBeatOffset, input.timelineTrimSec / projectSecondsPerBeat)
  const nextSourceBeatOffset = normalizeSourceBeatOffsetValue(sourceBeatOffset - consumedBeats)

  return {
    audioWarp: {
      ...audioWarp,
      sourceBeatOffset: nextSourceBeatOffset === 0 ? undefined : nextSourceBeatOffset,
    },
    consumedTimelineSec: consumedBeats * projectSecondsPerBeat,
    changed: consumedBeats > 0,
  }
}

export const calculateAudioTimelineTrimOffsets = (input: {
  clip: Pick<Clip, 'startSec' | 'duration' | 'leftPadSec' | 'bufferOffsetSec' | 'sourceDurationSec' | 'audioWarp'>
  bufferDurationSec: number
  timelineTrimSec: number
  projectBpm: number
}): AudioTimelineTrimOffsets => {
  let nextLeftPad = Math.max(0, input.clip.leftPadSec ?? 0)
  let nextBufOffset = Math.max(0, input.clip.bufferOffsetSec ?? 0)
  let nextAudioWarp: AudioWarp | undefined
  const consumePad = Math.min(nextLeftPad, input.timelineTrimSec)
  nextLeftPad -= consumePad
  const remaining = input.timelineTrimSec - consumePad

  if (remaining > 0) {
    const warpTrim = consumeWarpLeadingSilence({
      audioWarp: input.clip.audioWarp,
      projectBpm: input.projectBpm,
      timelineTrimSec: remaining,
    })

    const sourceTrimSec = remaining - warpTrim.consumedTimelineSec

    if (warpTrim.changed) nextAudioWarp = warpTrim.audioWarp

    if (sourceTrimSec > 0) {
      const sourceTrimBaseline = {
        ...input.clip,
        startSec: input.clip.startSec + warpTrim.consumedTimelineSec,
        leftPadSec: 0,
        audioWarp: warpTrim.audioWarp,
      }

      const sourceTrimMap = getResizeAudioClipTimeMap({
        clip: sourceTrimBaseline,
        bufferDurationSec: input.bufferDurationSec,
        projectBpm: input.projectBpm,
      })

      nextBufOffset = getSourceOffsetAfterTimelineTrim({
        clip: sourceTrimBaseline,
        bufferDurationSec: input.bufferDurationSec,
        timelineTrimSec: sourceTrimSec,
        map: sourceTrimMap,
      })
    }
  }

  return {
    leftPadSec: nextLeftPad,
    bufferOffsetSec: nextBufOffset,
    audioWarp: nextAudioWarp,
  }
}

const getSourceOffsetBeforeTimelineTrim = (input: {
  clip: Pick<Clip, 'bufferOffsetSec'>
  bufferDurationSec: number
  timelineRestoreSec: number
  map: AudioClipTimeMap | null
}) => {
  const currentOffset = Math.max(0, input.clip.bufferOffsetSec ?? 0)
  const map = input.map

  if (!map) return Math.max(0, currentOffset - input.timelineRestoreSec)
  const targetTimelineSec = map.sourceToTimelineSec(currentOffset) - input.timelineRestoreSec

  if (targetTimelineSec <= map.sourceToTimelineSec(0)) return 0
  let low = 0
  let high = currentOffset

  for (let index = 0; index < 32; index++) {
    const mid = (low + high) / 2

    if (map.sourceToTimelineSec(mid) < targetTimelineSec) low = mid
    else high = mid
  }

  return Math.max(0, Math.min(input.bufferDurationSec, high))
}

type AudioLeftResizeBaseline = Pick<Clip, 'startSec' | 'duration' | 'leftPadSec' | 'bufferOffsetSec' | 'sourceDurationSec' | 'audioWarp'>

// The earliest start a left drag may reach: where source offset 0 plays, never right of the clip's own start. The stored left pad stays as it is, so a drag restores trimmed audio but never grows the pad.
export function getAudioLeftResizeMinStartSec(input: {
  baselineClip: AudioLeftResizeBaseline
  bufferDurationSec: number
  projectBpm: number
}) {
  const clip = input.baselineClip

  const map = getResizeAudioClipTimeMap({
    clip,
    bufferDurationSec: input.bufferDurationSec,
    projectBpm: input.projectBpm,
  })

  const sourceStartSec = map
    ? map.sourceToTimelineSec(0) - Math.max(0, clip.leftPadSec ?? 0)
    : clip.startSec - Math.max(0, clip.bufferOffsetSec ?? 0)

  return Math.min(clip.startSec, sourceStartSec)
}

// The furthest end a right drag may reach: where the source ends on the timeline, never left of the clip's own end. A clip already past its source keeps its length.
export function getAudioRightResizeMaxEndSec(input: {
  baselineClip: AudioLeftResizeBaseline
  bufferDurationSec: number
  projectBpm: number
}) {
  const clip = input.baselineClip

  const map = getResizeAudioClipTimeMap({
    clip,
    bufferDurationSec: input.bufferDurationSec,
    projectBpm: input.projectBpm,
  })

  const sourceEndSec = map
    ? map.sourceToTimelineSec(input.bufferDurationSec)
    : clip.startSec + Math.max(0, clip.leftPadSec ?? 0) + input.bufferDurationSec - Math.max(0, clip.bufferOffsetSec ?? 0)

  return Math.max(clip.startSec + clip.duration, sourceEndSec)
}

export function calculateAudioLeftResizeTiming(input: {
  baselineClip: AudioLeftResizeBaseline
  fixedRightSec: number
  newStartSec: number
  bufferDurationSec: number
  projectBpm: number
}): AudioLeftResizeTiming {
  const delta = input.newStartSec - input.baselineClip.startSec
  let nextLeftPad = Math.max(0, input.baselineClip.leftPadSec ?? 0)
  let nextBufOffset = Math.max(0, input.baselineClip.bufferOffsetSec ?? 0)
  let nextAudioWarp: AudioWarp | undefined

  const map = getResizeAudioClipTimeMap({
    clip: input.baselineClip,
    bufferDurationSec: input.bufferDurationSec,
    projectBpm: input.projectBpm,
  })

  if (delta >= 0) {
    const trim = calculateAudioTimelineTrimOffsets({
      clip: input.baselineClip,
      bufferDurationSec: input.bufferDurationSec,
      timelineTrimSec: delta,
      projectBpm: input.projectBpm,
    })

    nextLeftPad = trim.leftPadSec
    nextBufOffset = trim.bufferOffsetSec
    nextAudioWarp = trim.audioWarp
  } else {
    const supply = -delta

    const restoredOffset = getSourceOffsetBeforeTimelineTrim({
      clip: input.baselineClip,
      bufferDurationSec: input.bufferDurationSec,
      timelineRestoreSec: supply,
      map,
    })

    nextBufOffset = restoredOffset
  }

  return {
    startSec: input.newStartSec,
    duration: Math.max(0, input.fixedRightSec - input.newStartSec),
    leftPadSec: nextLeftPad,
    bufferOffsetSec: nextBufOffset,
    audioWarp: nextAudioWarp,
  }
}
