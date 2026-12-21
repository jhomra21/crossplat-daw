import { normalizeClipFades, type ClipFades } from './clip-fades'
import type { Clip } from './types'

// A crossfade is the fade-in of an audio clip that starts where another audio clip ends (`ClipFades.crossfadeBeforeSec`). Both clips
// keep their stored extent and never overlap: while the crossfade is active the earlier clip plays on past its end and the later one
// plays from before its start, each from the audio its trim hides, so the two overlap only in what is played (see
// docs/plans/crossfades.md). The earlier clip's side is derived here and is never stored.

const ABUT_EPSILON_SEC = 1e-6

export type CrossfadeClip = Pick<Clip, 'id' | 'startSec' | 'duration' | 'leftPadSec' | 'bufferOffsetSec' | 'audioWarp' | 'fades' | 'midi'>

/** A fade over a span of timeline seconds, with the curve the core evaluates (the same Bezier as a clip fade). */
export type CrossfadeRegion = { startSec: number; endSec: number; curve: number; curvePosition: number }

export type Crossfade = {
  outgoingId: string
  incomingId: string
  /** The shared edge of the two clips. */
  borderSec: number
  /** Seconds of the crossfade before the border (the incoming clip plays them from before its start). */
  beforeSec: number
  /** Seconds after the border (the outgoing clip plays them past its end). */
  afterSec: number
  curve: number
  curvePosition: number
  incomingBufferOffsetSec: number
}

/** What a clip plays when crossfades are applied: its own extent, widened into its neighbour's, and the fades that replace its own. */
export type ClipCrossfadePlayback = {
  startSec: number
  duration: number
  bufferOffsetSec: number
  fadeIn?: CrossfadeRegion
  fadeOut?: CrossfadeRegion
}

export type CrossfadeLimits = { maxBeforeSec: number; maxAfterSec: number }

export type CrossfadeRefusal = { reason: string }

export const clipsAbut = (outgoing: Pick<CrossfadeClip, 'startSec' | 'duration'>, incoming: Pick<CrossfadeClip, 'startSec'>) => (
  Math.abs(outgoing.startSec + outgoing.duration - incoming.startSec) < ABUT_EPSILON_SEC
)

// Source seconds per timeline second, or undefined where the clip's source cannot be read past its edges by simple offset arithmetic:
// a clip without a decoded source of known length, or one warped by Stretch or with a beat offset.
const sourceRate = (clip: Pick<CrossfadeClip, 'audioWarp'>, projectBpm: number) => {
  const warp = clip.audioWarp

  if (warp?.enabled !== true) return 1

  if (warp.mode === 'stretch' || warp.sourceBeatOffset) return undefined

  const sourceBpm = warp.sourceBpm !== undefined && warp.sourceBpm > 0 ? warp.sourceBpm : projectBpm

  return projectBpm / sourceBpm
}

// Timeline seconds of source a clip has before its start (what its trim hides on the left) and after its end.
const sourceReach = (clip: CrossfadeClip, bufferDurationSec: number | undefined, projectBpm: number) => {
  const rate = sourceRate(clip, projectBpm)

  if (clip.midi || rate === undefined || bufferDurationSec === undefined || !(bufferDurationSec > 0)) return undefined
  const leftPad = Math.max(0, clip.leftPadSec ?? 0)
  const offset = Math.min(bufferDurationSec, Math.max(0, clip.bufferOffsetSec ?? 0))

  return {
    rate,
    preRollSec: leftPad > 0 ? 0 : offset / rate,
    tailSec: Math.max(0, (bufferDurationSec - offset) / rate - (clip.duration - leftPad)),
  }
}

const byStart = <T extends CrossfadeClip>(clips: readonly T[]) => clips.toSorted((left, right) => left.startSec - right.startSec)

const clampSec = (value: number) => Math.max(0, value)

/** The active crossfades of one track, keyed by the incoming clip's id. */
export const resolveTrackCrossfades = <T extends CrossfadeClip>(
  clips: readonly T[],
  bufferDurationSec: (clip: T) => number | undefined,
  projectBpm: number,
): Map<string, Crossfade> => {
  const crossfades = new Map<string, Crossfade>()
  const sorted = byStart(clips)

  for (let index = 1; index < sorted.length; index += 1) {
    const incoming = sorted[index]
    const outgoing = sorted[index - 1]

    if (!incoming || !outgoing || incoming.midi || !clipsAbut(outgoing, incoming)) continue
    const fades = normalizeClipFades(incoming.fades, incoming.duration)

    if (fades.crossfadeBeforeSec === undefined) continue
    const reachOut = sourceReach(outgoing, bufferDurationSec(outgoing), projectBpm)
    const reachIn = sourceReach(incoming, bufferDurationSec(incoming), projectBpm)

    if (!reachOut || !reachIn) continue
    // The two fades of a clip cannot overlap: what the outgoing clip's own start fade or crossfade already uses is not available.
    const outgoingStartFadeSec = crossfades.get(outgoing.id)?.afterSec ?? normalizeClipFades(outgoing.fades, outgoing.duration).fadeInSec
    const beforeSec = Math.min(fades.crossfadeBeforeSec, reachIn.preRollSec, clampSec(outgoing.duration - outgoingStartFadeSec))
    const afterSec = Math.min(fades.fadeInSec, reachOut.tailSec, incoming.duration)

    if (beforeSec + afterSec <= 0) continue

    crossfades.set(incoming.id, {
      outgoingId: outgoing.id,
      incomingId: incoming.id,
      borderSec: incoming.startSec,
      beforeSec,
      afterSec,
      curve: fades.fadeInCurve,
      curvePosition: fades.fadeInCurvePosition,
      incomingBufferOffsetSec: Math.max(0, incoming.bufferOffsetSec ?? 0) - beforeSec * reachIn.rate,
    })
  }

  return crossfades
}

/**
 * The playback of every clip a crossfade touches, keyed by clip id. Both sides use the same two region edges, and the outgoing curve is the
 * incoming one mirrored (curve negated, same position), which makes the two gains add up to exactly 1 at every frame.
 */
export const crossfadePlayback = (
  clips: readonly CrossfadeClip[],
  crossfades: ReadonlyMap<string, Crossfade>,
): Map<string, ClipCrossfadePlayback> => {
  const clipsById = new Map(clips.map((clip) => [clip.id, clip]))
  const playback = new Map<string, ClipCrossfadePlayback & { endSec: number }>()

  const entry = (id: string) => {
    const existing = playback.get(id)

    if (existing) return existing
    const clip = clipsById.get(id)

    if (!clip) return undefined
    const created: ClipCrossfadePlayback & { endSec: number } = { startSec: clip.startSec, endSec: clip.startSec + clip.duration, duration: clip.duration, bufferOffsetSec: Math.max(0, clip.bufferOffsetSec ?? 0) }
    playback.set(id, created)

    return created
  }

  for (const crossfade of crossfades.values()) {
    const incoming = entry(crossfade.incomingId)
    const outgoing = entry(crossfade.outgoingId)

    if (!incoming || !outgoing) continue
    const startSec = crossfade.borderSec - crossfade.beforeSec
    const endSec = crossfade.borderSec + crossfade.afterSec
    incoming.startSec = startSec
    incoming.bufferOffsetSec = crossfade.incomingBufferOffsetSec
    incoming.fadeIn = { startSec, endSec, curve: crossfade.curve, curvePosition: crossfade.curvePosition }
    outgoing.endSec = endSec
    outgoing.fadeOut = { startSec, endSec, curve: crossfade.curve === 0 ? 0 : -crossfade.curve, curvePosition: crossfade.curvePosition }
  }

  return new Map([...playback].map(([id, { endSec, ...rest }]) => [id, { ...rest, duration: endSec - rest.startSec }]))
}

const limitsFor = <T extends CrossfadeClip>(
  outgoing: T,
  incoming: T,
  bufferDurationSec: (clip: T) => number | undefined,
  projectBpm: number,
): (CrossfadeLimits & { outgoingId: string }) | CrossfadeRefusal => {
  if (!clipsAbut(outgoing, incoming)) return { reason: 'Crossfades need two clips that touch' }

  if (incoming.midi || outgoing.midi) return { reason: 'Only audio clips can be crossfaded' }

  const reachOut = sourceReach(outgoing, bufferDurationSec(outgoing), projectBpm)
  const reachIn = sourceReach(incoming, bufferDurationSec(incoming), projectBpm)

  if (!reachOut || !reachIn) return { reason: 'Stretch-warped and unloaded clips cannot be crossfaded' }
  const outgoingStartFadeSec = normalizeClipFades(outgoing.fades, outgoing.duration).fadeInSec
  const incomingEndFadeSec = normalizeClipFades(incoming.fades, incoming.duration).fadeOutSec
  const maxBeforeSec = Math.min(reachIn.preRollSec, clampSec(outgoing.duration - outgoingStartFadeSec))
  const maxAfterSec = Math.min(reachOut.tailSec, clampSec(incoming.duration - incomingEndFadeSec))

  return maxBeforeSec + maxAfterSec > 0
    ? { outgoingId: outgoing.id, maxBeforeSec, maxAfterSec }
    : { reason: 'The clips have no audio beyond their edges to crossfade' }
}

/** How far a crossfade can reach on each side of the border of every pair of touching clips on a track, keyed by the incoming clip's id. */
export const trackCrossfadeLimits = <T extends CrossfadeClip>(
  clips: readonly T[],
  bufferDurationSec: (clip: T) => number | undefined,
  projectBpm: number,
): Map<string, CrossfadeLimits & { outgoingId: string }> => {
  const sorted = byStart(clips)
  const limits = new Map<string, CrossfadeLimits & { outgoingId: string }>()

  for (let index = 1; index < sorted.length; index += 1) {
    const incoming = sorted[index]
    const outgoing = sorted[index - 1]
    const result = incoming && outgoing ? limitsFor(outgoing, incoming, bufferDurationSec, projectBpm) : undefined

    if (incoming && result && 'outgoingId' in result) limits.set(incoming.id, result)
  }

  return limits
}

/** The limits for one clip and the clip before it, or why a crossfade cannot be made there. */
export const crossfadeLimits = <T extends CrossfadeClip>(
  clips: readonly T[],
  incomingId: string,
  bufferDurationSec: (clip: T) => number | undefined,
  projectBpm: number,
): (CrossfadeLimits & { outgoingId: string }) | CrossfadeRefusal => {
  const sorted = byStart(clips)
  const index = sorted.findIndex((clip) => clip.id === incomingId)
  const incoming = sorted[index]
  const outgoing = sorted[index - 1]

  return incoming && outgoing ? limitsFor(outgoing, incoming, bufferDurationSec, projectBpm) : { reason: 'Crossfades need two clips that touch' }
}

/** The incoming clip's fades with its start fade made a crossfade of these lengths (clamped to the limits), or with the crossfade removed. */
export const withCrossfade = (
  incoming: Pick<CrossfadeClip, 'fades' | 'duration'>,
  limits: CrossfadeLimits,
  beforeSec: number,
  afterSec: number,
): ClipFades => normalizeClipFades({
  ...incoming.fades,
  fadeInStartSec: 0,
  fadeInSec: Math.min(Math.max(0, afterSec), limits.maxAfterSec),
  crossfadeBeforeSec: Math.min(Math.max(0, beforeSec), limits.maxBeforeSec),
}, incoming.duration)

export const withoutCrossfade = (incoming: Pick<CrossfadeClip, 'fades' | 'duration'>): ClipFades => normalizeClipFades({
  ...incoming.fades,
  fadeInStartSec: 0,
  fadeInSec: 0,
  crossfadeBeforeSec: undefined,
}, incoming.duration)

export type CreateFadePlan<T extends CrossfadeClip> = { clip: T; fades: ClipFades } | CrossfadeRefusal

/**
 * What Create Fade/Crossfade does to a time range on one track. A range across the border of two touching audio clips crossfades exactly
 * the selected span (clamped to the limits); a range that holds the start or end of a single clip fades that clip in or out over it.
 */
export const planCreateFade = <T extends CrossfadeClip>(
  clips: readonly T[],
  range: { startSec: number; endSec: number },
  bufferDurationSec: (clip: T) => number | undefined,
  projectBpm: number,
): CreateFadePlan<T> => {
  const sorted = byStart(clips)
  const across = sorted.findIndex((clip, index) => index > 0 && clip.startSec > range.startSec + ABUT_EPSILON_SEC && clip.startSec < range.endSec - ABUT_EPSILON_SEC)
  const incoming = sorted[across]
  const outgoing = sorted[across - 1]

  if (incoming && outgoing) {
    const limits = limitsFor(outgoing, incoming, bufferDurationSec, projectBpm)

    if ('reason' in limits) return limits
    const beforeSec = Math.min(incoming.startSec - range.startSec, limits.maxBeforeSec)
    const afterSec = Math.min(range.endSec - incoming.startSec, limits.maxAfterSec)

    return beforeSec + afterSec > 0
      ? { clip: incoming, fades: withCrossfade(incoming, limits, beforeSec, afterSec) }
      : { reason: 'The clips have no audio beyond their edges to crossfade' }
  }

  const touched = sorted.filter((clip) => clip.startSec < range.endSec - ABUT_EPSILON_SEC && clip.startSec + clip.duration > range.startSec + ABUT_EPSILON_SEC)
  const clip = touched.length === 1 ? touched[0] : undefined

  if (!clip) return { reason: 'Select a range over the edge of one clip, or over the border between two touching clips' }

  if (clip.midi) return { reason: 'Only audio clips can be faded' }

  const fades = normalizeClipFades(clip.fades, clip.duration)
  const endSec = clip.startSec + clip.duration

  if (range.startSec <= clip.startSec + ABUT_EPSILON_SEC && range.endSec < endSec) {
    return { clip, fades: normalizeClipFades({ ...fades, fadeInStartSec: 0, fadeInSec: range.endSec - clip.startSec, crossfadeBeforeSec: undefined }, clip.duration) }
  }

  if (range.endSec >= endSec - ABUT_EPSILON_SEC && range.startSec > clip.startSec) {
    return { clip, fades: normalizeClipFades({ ...fades, fadeOutEndSec: 0, fadeOutSec: endSec - range.startSec }, clip.duration) }
  }

  return { reason: 'Select a range that starts at the beginning or reaches the end of the clip' }
}
