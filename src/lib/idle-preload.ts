// Starts lazy chunk downloads once the main thread is idle, so the first panel, dialog or export opens without a wait. A failed
// preload is ignored: the real use retries the import and reports its own error.
export const preloadWhenIdle = (loaders: readonly (() => Promise<object>)[]) => {
  const run = () => {
    for (const load of loaders) void load().catch(() => undefined)
  }

  // Safari has no requestIdleCallback; one delayed run stands in for it and fires once, so nothing needs cleanup.
  if ('requestIdleCallback' in globalThis) globalThis.requestIdleCallback(run)
  else globalThis.setTimeout(run, 2000)
}
