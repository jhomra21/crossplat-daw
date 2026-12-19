// A suspended or closed AudioContext renders nothing, so no report arrives to move a meter, a device painter or the
// spectrum. The context's own statechange event is what clears them: the last level would otherwise stay on screen.
export const createContextSuspendWatch = (displays: { deviceTap: { reset: () => void }; meters: { reset: () => void }; spectrum: { reset: () => void } }) => {
  let release: (() => void) | undefined

  // Watches this context only; `undefined` (or the next context) stops watching the previous one.
  // A context without events (a test double) never reports a change.
  return (context: { readonly state: string; addEventListener?: EventTarget["addEventListener"]; removeEventListener?: EventTarget["removeEventListener"] } | undefined) => {
    release?.()
    release = undefined

    if (!context) return

    const onStateChange = () => {
      if (context.state === "running") return
      displays.deviceTap.reset()
      displays.meters.reset()
      displays.spectrum.reset()
    }

    context.addEventListener?.("statechange", onStateChange)
    release = () => context.removeEventListener?.("statechange", onStateChange)
  }
}
