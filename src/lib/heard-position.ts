import { nextLoopBoundaryFrame } from '@daw-browser/audio-engine/loop-frame-schedule'
import { arrangementFrameAt, positionSegmentIndex, type PositionSegment } from '~/lib/portable-playback-state'

// The song frame `frame` follows the block that ends at context frame `contextFrame`, and leaves the effects `latencyFrames` later.
export type HeardAnchor = { frame: number; contextFrame: number; latencyFrames: number; startFrame: number }

type OutputClock = Pick<AudioContext, 'currentTime' | 'sampleRate' | 'outputLatency'> & Partial<Pick<AudioContext, 'getOutputTimestamp'>>

// The context time that leaves the output device now.
const outputTimeSec = (clock: OutputClock, nowMs: number) => {
  const { contextTime = 0, performanceTime = 0 } = clock.getOutputTimestamp?.() ?? {}

  return performanceTime > 0
    ? contextTime + (nowMs - performanceTime) / 1000
    : clock.currentTime - (clock.outputLatency || 0)
}

// The song frame that is heard now, counted straight on through a loop. It is the start until the first sample is heard.
const unheldFrame = (anchor: HeardAnchor, clock: OutputClock, nowMs: number) =>
  anchor.frame - anchor.latencyFrames + outputTimeSec(clock, nowMs) * clock.sampleRate - anchor.contextFrame

export const heardFrame = (anchor: HeardAnchor, clock: OutputClock, nowMs: number) => Math.max(anchor.startFrame, unheldFrame(anchor, clock, nowMs))

// Where the playhead is at each moment to come, on the clock of performance.now(): straight between two points, a jump where two
// points share a moment, and still after the last. `originMs` is when frame 0 would be heard.
export type PlayheadPath = { points: readonly { ms: number; sec: number }[]; originMs: number; segments?: readonly PositionSegment[]; startFrame: number }

export const standingPath = (sec: number): PlayheadPath => ({ points: [{ ms: 0, sec }], originMs: 0, startFrame: 0 })

const PATH_MS = 2_000

// A path is replaced this long before it ends, so a page that is busy for less never lets the line stop.
const PATH_SPARE_MS = 500

// Less than half a display frame at 120 Hz. The output clock itself is read a little differently each time.
const PATH_DRIFT_MS = 4

// Many passes of a very short loop.
const PATH_POINTS = 256

// Counts as `heardFrame` does. Returns `previous` for as long as that still says the same.
export const heardPath = (previous: PlayheadPath | undefined, input: {
  anchor: HeardAnchor
  segments: readonly PositionSegment[]
  clock: OutputClock
  nowMs: number
}): PlayheadPath => {
  const { anchor, segments, clock, nowMs } = input
  const frameMs = 1000 / clock.sampleRate
  const originMs = nowMs - unheldFrame(anchor, clock, nowMs) * frameMs

  if (previous && previous.segments === segments && previous.startFrame === anchor.startFrame
    && Math.abs(previous.originMs - originMs) < PATH_DRIFT_MS && (previous.points.at(-1)?.ms ?? 0) - nowMs > PATH_SPARE_MS) return previous

  const secAt = (frame: number) => arrangementFrameAt(segments, frame) / clock.sampleRate
  let frame = heardFrame(anchor, clock, nowMs)
  const lastFrame = frame + PATH_MS / frameMs
  const points = [{ ms: nowMs, sec: secAt(frame) }]

  if (originMs + frame * frameMs > nowMs) points.push({ ms: originMs + frame * frameMs, sec: secAt(frame) })

  while (frame < lastFrame && points.length < PATH_POINTS) {
    const index = positionSegmentIndex(segments, frame)
    const next = Math.min(lastFrame, segments[index + 1]?.fromFrame ?? lastFrame, nextLoopBoundaryFrame(frame, segments[index]?.loop) ?? lastFrame)
    const ms = originMs + next * frameMs
    points.push({ ms, sec: secAt(frame) + (next - frame) / clock.sampleRate }, { ms, sec: secAt(next) })
    frame = next
  }

  return { points, originMs, segments, startFrame: anchor.startFrame }
}

export const pathSecAt = ({ points }: PlayheadPath, ms: number) => {
  const index = points.findLastIndex((point) => point.ms <= ms)
  const from = points[Math.max(0, index)]
  const to = points[index + 1]

  if (!from) return 0

  return !to || index < 0 ? from.sec : from.sec + (to.sec - from.sec) * (ms - from.ms) / (to.ms - from.ms)
}
