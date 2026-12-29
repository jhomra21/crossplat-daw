type AlarmSource = {
  onended: ((event: Event) => void) | null
  start: (when: number) => void
  stop: (when?: number) => void
  disconnect: () => void
}

// Calls back once the audio clock has passed `until`, and returns how to cancel that. It is a silent source ending, so it
// waits for what was rendered, not for wall time: a suspended context does not reach it.
export const setAudioClockAlarm = (createSource: () => AlarmSource, from: number, until: number, onReached: () => void) => {
  const source = createSource()
  source.onended = () => {
    source.onended = null
    source.disconnect()
    onReached()
  }

  source.start(from)
  source.stop(until)

  return () => {
    if (!source.onended) return
    source.onended = null
    source.stop()
    source.disconnect()
  }
}

// Silent and connected, so every browser renders it and reports its end.
export const createSilentSource = (ctx: AudioContext) => {
  const source = ctx.createConstantSource()
  source.offset.value = 0
  source.connect(ctx.destination)

  return source
}
