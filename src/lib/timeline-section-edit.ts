import { automationTargetKey, valueAtAutomationTime, type AutomationEnvelope, type AutomationInterpolation, type AutomationTarget, type ClipCreateSnapshot } from '@daw-browser/shared'
import { retempoSeconds } from '@daw-browser/timeline-core/retempo'
import type { Clip, Track } from '@daw-browser/timeline-core/types'
import { trackFreezeClipKey } from '@daw-browser/timeline-core/track-freeze'
import { normalizeClipFades } from '@daw-browser/timeline-core/clip-fades'
import { splitClip } from '@daw-browser/timeline-core/split-clip'
import { buildClipCreateSnapshot } from '~/lib/clip-create'
import type { TimelineTimeRange } from '~/lib/timeline-range-selection'

type TimelineSection = {
  range: TimelineTimeRange
  trackIds: Track['id'][]
}

export type SectionClipFragment = {
  sourceClipId: string
  // Where a frozen track finds the window the pasted clip plays.
  freezeSourceClipKey: string
  sourceTrackId: Track['id']
  targetTrackId: Track['id']
  startOffsetSec: number
  duration: number
  clip: ClipCreateSnapshot
  buffer: AudioBuffer | null
}

export type SectionAutomationFragment = {
  targetTrackId: Track['id']
  parameterId: string
  enabled: boolean
  points: Array<{
    id: string
    timeOffsetSec: number
    value: number
    interpolation: AutomationInterpolation
  }>
}

const clipEndSec = (clip: Pick<Clip, 'startSec' | 'duration'>) => clip.startSec + clip.duration

const intersectsRange = (
  item: { startSec: number; endSec: number },
  range: TimelineTimeRange,
) => item.startSec < range.endSec && item.endSec > range.startSec

export const buildTrimmedClipCreateSnapshot = (
  clip: Clip<AudioBuffer | null>,
  input: { startSec: number; endSec: number; bpm: number; preserveHistoryRef?: boolean },
): ClipCreateSnapshot => {
  const startSplit = splitClip({
    ...clip,
    bufferDurationSec: clip.buffer?.duration,
  }, input.startSec, input.bpm)

  const fromStart = startSplit ? { ...clip, ...startSplit.right } : clip

  const endSplit = splitClip({
    ...fromStart,
    bufferDurationSec: clip.buffer?.duration,
  }, input.endSec, input.bpm)

  const trimmed = endSplit ? { ...fromStart, ...endSplit.left } : fromStart

  return {
    ...buildClipCreateSnapshot(clip, { preserveHistoryRef: input.preserveHistoryRef ?? false }),
    startSec: trimmed.startSec,
    duration: trimmed.duration,
    fades: trimmed.fades,
    timing: {
      leftPadSec: trimmed.leftPadSec,
      bufferOffsetSec: trimmed.bufferOffsetSec,
      midiOffsetBeats: trimmed.midiOffsetBeats,
    },
    audioWarp: trimmed.audioWarp ?? clip.audioWarp,
  }
}

export const buildSectionClipFragments = (input: {
  tracks: Track<AudioBuffer>[]
  section: TimelineSection
  bpm: number
}): SectionClipFragment[] => {
  const selectedTrackIds = new Set(input.section.trackIds)

  return input.tracks
    .filter((track) => selectedTrackIds.has(track.id))
    .flatMap((track) => track.clips.flatMap((clip) => {
      if (!intersectsRange({ startSec: clip.startSec, endSec: clipEndSec(clip) }, input.section.range)) return []
      const snapshot = buildTrimmedClipCreateSnapshot(clip, { ...input.section.range, bpm: input.bpm })

      return [{
        sourceClipId: clip.id,
        freezeSourceClipKey: trackFreezeClipKey(clip),
        sourceTrackId: track.id,
        targetTrackId: track.id,
        startOffsetSec: snapshot.startSec - input.section.range.startSec,
        duration: snapshot.duration,
        clip: {
          ...snapshot,
          startSec: snapshot.startSec - input.section.range.startSec,
          // The fragment is placed away from the clip it abutted, so its crossfade would attach to whatever it lands next to.
          fades: snapshot.fades && normalizeClipFades({ ...snapshot.fades, crossfadeBeforeSec: undefined }, snapshot.duration),
        },
        buffer: clip.buffer ?? null,
      }]
    }))
}

const valueAtTime = (envelope: AutomationEnvelope, timeSec: number) => (
  valueAtAutomationTime(envelope.points, timeSec, envelope.points[0]?.value ?? 0)
)

export const buildAutomationFragment = (
  envelope: AutomationEnvelope,
  range: TimelineTimeRange,
): SectionAutomationFragment | null => {
  if (envelope.target.kind !== 'track') return null
  const interior = envelope.points.filter((point) => point.timeSec > range.startSec && point.timeSec < range.endSec)

  if (interior.length === 0 && envelope.points.length === 0) return null

  return {
    targetTrackId: envelope.target.trackId,
    parameterId: envelope.parameterId,
    enabled: envelope.enabled,
    points: [
      { id: `${envelope.id}:start`, timeOffsetSec: 0, value: valueAtTime(envelope, range.startSec), interpolation: 'linear' },
      ...interior.map((point) => ({
        id: point.id,
        timeOffsetSec: point.timeSec - range.startSec,
        value: point.value,
        interpolation: point.interpolation,
      })),
      { id: `${envelope.id}:end`, timeOffsetSec: range.endSec - range.startSec, value: valueAtTime(envelope, range.endSec), interpolation: 'linear' },
    ],
  }
}

export const pasteAutomationFragment = (input: {
  envelope: AutomationEnvelope | undefined
  fragment: SectionAutomationFragment
  projectId: string
  destinationStartSec: number
  updatedAt: number
  // The tempo the fragment and destination were made at, and the tempo the envelope is at: only the pasted points are converted.
  retempo?: { fromBpm: number; toBpm: number }
}): AutomationEnvelope => {
  const target: AutomationTarget = { kind: 'track', trackId: input.fragment.targetTrackId }
  const targetKey = automationTargetKey(target, input.fragment.parameterId)
  const atEnvelopeTempo = (seconds: number) => input.retempo ? retempoSeconds(seconds, input.retempo.fromBpm, input.retempo.toBpm) : seconds
  const destinationStartSec = atEnvelopeTempo(input.destinationStartSec)
  const destinationEndSec = atEnvelopeTempo(input.destinationStartSec + Math.max(...input.fragment.points.map((point) => point.timeOffsetSec)))

  const preserved = input.envelope?.points.filter((point) => (
    point.timeSec < destinationStartSec || point.timeSec > destinationEndSec
  )) ?? []

  return {
    id: input.envelope?.id ?? targetKey,
    projectId: input.projectId,
    target,
    targetKey,
    parameterId: input.fragment.parameterId,
    enabled: input.fragment.enabled,
    points: [
      ...preserved,
      ...input.fragment.points.map((point) => ({
        id: `${point.id}:paste:${input.destinationStartSec}`,
        timeSec: atEnvelopeTempo(input.destinationStartSec + point.timeOffsetSec),
        value: point.value,
        interpolation: point.interpolation,
      })),
    ].sort((left, right) => left.timeSec - right.timeSec),
    updatedAt: input.updatedAt,
  }
}

// Same spans within this many seconds are one span: fragments cut from touching clips meet to a float's width.
const SPAN_JOIN_SEC = 1e-6

export type PasteClearRange = { trackIds: Track['id'][]; startSec: number; endSec: number }

// What a paste replaces. A time selection replaces its whole span on each of its tracks, gaps included. Whole clips replace,
// per track, only the spans their fragments cover. Tracks with the same spans share a range, which is one range-delete action each.
export const planPasteClearRanges = (
  clipboard: {
    isTimeSelection: boolean
    durationSec: number
    trackIds: Track['id'][]
    clips: ReadonlyArray<Pick<SectionClipFragment, 'targetTrackId' | 'startOffsetSec' | 'duration'>>
  },
  destinationStartSec: number,
): PasteClearRange[] => {
  if (clipboard.isTimeSelection) {
    return clipboard.trackIds.length > 0 && clipboard.durationSec > 0
      ? [{ trackIds: clipboard.trackIds, startSec: destinationStartSec, endSec: destinationStartSec + clipboard.durationSec }]
      : []
  }

  const spansByTrack = new Map<Track['id'], Array<{ startSec: number; endSec: number }>>()

  for (const fragment of clipboard.clips) {
    const spans = spansByTrack.get(fragment.targetTrackId) ?? []
    const startSec = destinationStartSec + fragment.startOffsetSec
    spans.push({ startSec, endSec: startSec + fragment.duration })
    spansByTrack.set(fragment.targetTrackId, spans)
  }

  const trackIdsBySpans = new Map<string, { spans: Array<{ startSec: number; endSec: number }>; trackIds: Track['id'][] }>()

  for (const [trackId, spans] of spansByTrack) {
    const merged = spans.sort((left, right) => left.startSec - right.startSec).reduce<Array<{ startSec: number; endSec: number }>>((result, span) => {
      const last = result[result.length - 1]

      if (last && span.startSec <= last.endSec + SPAN_JOIN_SEC) last.endSec = Math.max(last.endSec, span.endSec)
      else result.push({ ...span })

      return result
    }, [])

    const key = JSON.stringify(merged)
    const group = trackIdsBySpans.get(key)

    if (group) group.trackIds.push(trackId)
    else trackIdsBySpans.set(key, { spans: merged, trackIds: [trackId] })
  }

  return [...trackIdsBySpans.values()].flatMap((group) => group.spans.map((span) => ({ trackIds: group.trackIds, ...span })))
}
