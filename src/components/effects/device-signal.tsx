import { createContext, createEffect, createMemo, useContext, type Accessor } from 'solid-js'
import { deviceInstanceId } from '@daw-browser/audio-engine/device-tap'
import type { DeviceChainLevels, DeviceStageLevels, InstrumentActivity } from '@daw-browser/audio-engine/device-tap'
import { framePainter } from '~/lib/frame-loop'

// The two subscriptions useTimelinePlayback offers (the browser engine and the Mac host answer both): the newest subscriber is the
// track the core measures, and the one it replaces hears null.
export type DeviceTapSource = {
  subscribeChain: (trackId: string, listener: (levels: DeviceChainLevels | null) => void) => () => void
  subscribeActivity: (trackId: string, listener: (activity: InstrumentActivity | null) => void) => () => void
}

// A device of the chain as its meters find it: a built-in by its effect id, a VST3 (which the Mac host renders itself, instanceId 0)
// by its place among the chain's VST3s.
export type DeviceRef = { builtin: string } | { external: number }

export const deviceKey = (device: DeviceRef) => 'builtin' in device ? device.builtin : `external:${device.external}`

export const stageOf = (chain: DeviceChainLevels | null, device: DeviceRef): DeviceStageLevels | undefined => {
  if (!chain) return undefined

  if ('builtin' in device) {
    const instanceId = deviceInstanceId(device.builtin)

    return chain.stages.find((stage) => stage.instanceId === instanceId)
  }

  return chain.stages.filter((stage) => stage.instanceId === 0)[device.external]
}

// A gate holds its gain down while nothing comes in; there is no signal for it to be taking gain off, so no reduction is shown.
const silentInput = 1e-4

export const reductionOf = (stage: DeviceStageLevels | undefined) =>
  stage && Math.max(stage.input.peak.left, stage.input.peak.right) > silentInput ? stage.gainReductionDb : 0

// What a painter is given each frame: the newest report of the chain and of the instrument (null once the core stops reporting),
// the notes struck since the last frame, and the time since it.
export type DeviceFrame = {
  chain: DeviceChainLevels | null
  activity: InstrumentActivity | null
  noteOns: ReadonlySet<number>
  dtMs: number
  nowMs: number
}

// Writes a frame to the DOM and says whether it needs the next one.
export type DevicePainter = (frame: DeviceFrame) => boolean

export type DeviceSignal = { watch: (painter: DevicePainter) => () => void }

// The core reports at about 30 Hz, so the painters run at most that often: once per report, or, while a ballistic tail runs after
// the reports ended (the core delivers null), once per this gap.
const paintGapMs = 1000 / 30 - 2

const reportsSignal = (chain: DeviceChainLevels | null, activity: InstrumentActivity | null) =>
  (chain?.stages.some((stage) => reductionOf(stage) > 0.01 || stage.input.peak.left > silentInput || stage.input.peak.right > silentInput || stage.output.peak.left > silentInput || stage.output.peak.right > silentInput) ?? false)
  || (activity !== null && (activity.activeVoices > 0 || activity.noteOns.length > 0 || activity.playheads.length > 0))

// The signal of the device panel: it follows `trackId` (undefined while the panel is closed) and hands what the core measures to the
// painters of the devices on screen. Reports go into plain fields, never into signals, so a report re-renders nothing; the painters
// write transforms and opacities from one shared frame loop. A report requests one frame unless it and the one before it were both
// silent; the core keeps reporting while a session lives, so the levels never go stale without a report saying so.
export const createDeviceSignal = (input: { source: Accessor<DeviceTapSource | undefined>; trackId: Accessor<string | undefined> }): DeviceSignal => {
  const painters = new Set<DevicePainter>()
  const noteOns = new Set<number>()
  let chain: DeviceChainLevels | null = null
  let activity: InstrumentActivity | null = null
  let lastTickMs: number | undefined
  let reported = false
  let quiet = true

  // A report, a new painter or a released track asks for a paint now. Without one, a frame that arrives is a ballistic tail: it
  // waits out the gap and asks again, so a tail paints at the report rate and needs no timer.
  const frames = framePainter((nowMs) => {
    if (!reported && lastTickMs !== undefined && nowMs - lastTickMs < paintGapMs) return true
    const frame: DeviceFrame = { chain, activity, noteOns, dtMs: lastTickMs === undefined ? 16 : Math.min(100, nowMs - lastTickMs), nowMs }
    const reportCarriesSignal = reported && reportsSignal(chain, activity)
    let busy = false

    reported = false
    lastTickMs = nowMs

    for (const painter of painters) busy = painter(frame) || busy
    noteOns.clear()

    if (!busy) lastTickMs = undefined

    // A report that carries signal is followed by the next report, which is the next frame. Only a tail, which no report is
    // coming to drive (the traces falling after the signal went silent, or after the core stopped reporting), asks for frames itself.
    return busy && !reportCarriesSignal
  })

  const wake = () => {
    reported = true
    frames.invalidate()
  }

  const received = () => {
    const wasQuiet = quiet

    quiet = !reportsSignal(chain, activity)

    if (!wasQuiet || !quiet) wake()
  }

  // Props-backed inputs are notified whenever anything their props are built from changes. The memos pass on only a different
  // source or track, because every resubscription takes the tap away and gives it back, blanking the meters.
  const source = createMemo(input.source)
  const track = createMemo(input.trackId)

  createEffect(
    () => ({ source: source(), trackId: track() }),
    ({ source, trackId }) => {
      if (!source || trackId === undefined) return

      const stopChain = source.subscribeChain(trackId, (levels) => {
        chain = levels
        received()
      })

      const stopActivity = source.subscribeActivity(trackId, (next) => {
        activity = next

        for (const note of next?.noteOns ?? []) noteOns.add(note)
        received()
      })

      return () => {
        stopChain()
        stopActivity()
        chain = null
        activity = null
        noteOns.clear()
        quiet = true
        wake()
      }
    },
  )

  return {
    watch: (painter) => {
      painters.add(painter)
      wake()

      return () => {
        painters.delete(painter)
      }
    },
  }
}

export const DeviceSignalContext = createContext<DeviceSignal | null>(null)

export const useDeviceSignal = () => useContext(DeviceSignalContext)

// Paints a device from the signal for as long as it is on screen; a painter starts afresh when the key it was made for changes.
export const useDevicePainter = <Key,>(key: Accessor<Key>, makePainter: (key: Key) => DevicePainter) => {
  const signal = useDeviceSignal()

  createEffect(key, (value) => signal?.watch(makePainter(value)))
}
