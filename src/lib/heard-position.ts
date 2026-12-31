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
export const heardFrame = (anchor: HeardAnchor, clock: OutputClock, nowMs: number) => Math.max(
  anchor.startFrame,
  anchor.frame - anchor.latencyFrames + outputTimeSec(clock, nowMs) * clock.sampleRate - anchor.contextFrame,
)
