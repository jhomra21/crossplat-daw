import type { SpectrumFrame } from "@daw-browser/audio-engine/audio-engine"
import type { SpectrumSettings } from "@daw-browser/shared"
import type { PortableSession } from "~/lib/portable-paged-sources"

// The spectrum of the browser renderer. Only the master has one: the core hands back the levels of a track, not its audio.
export const createPlaybackSpectrum = (active: () => PortableSession | undefined) => {
  const listeners = new Set<() => void>()

  return {
    hasSource: (targetId: string) => targetId === "master" && active() !== undefined,
    read: (targetId: string, settings: SpectrumSettings): SpectrumFrame | null =>
      targetId === "master" ? active()?.readMasterSpectrum?.(settings) ?? null : null,
    subscribeSource: (listener: () => void) => {
      listeners.add(listener)

      return () => listeners.delete(listener)
    },
    // Call after `playback.active` changed: a reader that stopped for want of a source starts again, one that lost its source stops.
    sourceChanged: () => {
      for (const listener of listeners) listener()
    },
  }
}

export type PlaybackSpectrum = ReturnType<typeof createPlaybackSpectrum>
