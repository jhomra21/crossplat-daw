import { createSilentSource, setAudioClockAlarm } from './audio-clock-alarm'
import type { getEffectChainTiming } from './effects/timing'

// A frozen or fully fed back effect never falls silent, and near-endless feedback takes hours: past this it is cut.
const LONGEST_SEC = 120

// Filters and level detectors settle after their input without declaring a tail, and routing changes fade.
const SETTLING_SEC = 0.25

type RingOutTiming = {
  latencyFrames: number
  tail: ReturnType<typeof getEffectChainTiming>['tail']
}

// Waits, by the audio clock, until what was already sent into a path has come out of it.
export const createRingOut = () => {
  let cancelAlarm: (() => void) | null = null

  return {
    active: () => cancelAlarm !== null,
    start: (ctx: AudioContext, { latencyFrames, tail }: RingOutTiming, onSilent: () => void) => {
      const soundingSec = tail.kind === 'unbounded' ? LONGEST_SEC : (latencyFrames + tail.frames) / ctx.sampleRate
      const until = ctx.currentTime + Math.min(LONGEST_SEC, soundingSec) + SETTLING_SEC

      cancelAlarm = setAudioClockAlarm(() => createSilentSource(ctx), ctx.currentTime, until, () => {
        cancelAlarm = null
        onSilent()
      })
    },
    cancel: () => {
      cancelAlarm?.()
      cancelAlarm = null
    },
  }
}
