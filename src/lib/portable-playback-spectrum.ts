import { nativeGraphNodeId } from "@daw-browser/audio-engine/native-host-wire"
import type { SpectrumFrame } from "@daw-browser/audio-engine/audio-engine"
import type { SpectrumSettings } from "@daw-browser/shared"
import type { PortableSession } from "~/lib/portable-paged-sources"
import type { PortablePlaybackState } from "~/lib/portable-playback-state"

type SpectrumListener = (frame: SpectrumFrame | null) => void

type Subscriber = { targetId: string; settings: SpectrumSettings; listener: SpectrumListener; framed: boolean }

// The spectrum of the browser renderer: the core analyses the output of one graph node at a time, the one subscribed last,
// and its frames go to the subscribers of that node. A subscriber that leaves hands the analysis back to the one before it;
// the last to leave stops the core.
export const createPlaybackSpectrum = (playback: Pick<PortablePlaybackState, "playing" | "activeGraph">) => {
  const subscribers: Subscriber[] = []
  let session: Pick<PortableSession, "selectSpectrum" | "onSpectrum"> | undefined
  let release: (() => void) | undefined
  let selected: { nodeId: bigint; settings: SpectrumSettings } | undefined

  // A track has a node whether or not the published graph holds it yet; the master's id is the graph's.
  const nodeOf = (subscriber: Subscriber) => {
    if (subscriber.targetId !== "master") return nativeGraphNodeId(subscriber.targetId)
    const masterNodeId = playback.activeGraph?.masterNodeId

    return masterNodeId === undefined ? undefined : nativeGraphNodeId(masterNodeId)
  }

  // A subscriber that never received a frame is already empty, so subscribing notifies nobody.
  const clear = () => {
    for (const subscriber of subscribers) {
      if (!subscriber.framed) continue
      subscriber.framed = false
      subscriber.listener(null)
    }
  }

  const push = (frame: SpectrumFrame) => {
    // The core analyses every quantum whatever the transport does: a paused transport shows no spectrum.
    if (!playback.playing || frame.nodeId !== selected?.nodeId) return

    for (const subscriber of subscribers) {
      if (nodeOf(subscriber) !== frame.nodeId) continue
      subscriber.framed = true
      subscriber.listener(frame)
    }
  }

  const sync = () => {
    const wanted = session ? subscribers.at(-1) : undefined
    const nodeId = wanted && nodeOf(wanted)

    if (!wanted || nodeId === undefined) {
      if (selected) session?.selectSpectrum?.(null, selected.settings)
      release?.()
      release = undefined
      selected = undefined

      return
    }

    if (selected?.nodeId === nodeId && selected.settings.block === wanted.settings.block && selected.settings.channel === wanted.settings.channel) return
    release ??= session?.onSpectrum?.(push)
    selected = { nodeId, settings: wanted.settings }
    clear()
    session?.selectSpectrum?.(nodeId, wanted.settings)
  }

  return {
    subscribe: (targetId: string, settings: SpectrumSettings, listener: SpectrumListener) => {
      const subscriber = { targetId, settings, listener, framed: false }
      subscribers.push(subscriber)
      sync()

      return () => {
        const index = subscribers.indexOf(subscriber)

        if (index < 0) return
        subscribers.splice(index, 1)
        sync()
      }
    },
    // Call after `playback.active` and `playback.activeGraph` changed: the new session analyses what is subscribed, and the old one's frame is gone.
    attach: (next: Pick<PortableSession, "selectSpectrum" | "onSpectrum"> | undefined) => {
      release?.()
      release = undefined
      selected = undefined
      session = next
      clear()
      sync()
    },
    // The transport paused: the display rests empty until it plays again.
    reset: clear,
  }
}

export type PlaybackSpectrum = ReturnType<typeof createPlaybackSpectrum>
