import { FX_DEVICE_HEIGHT_PX } from '~/lib/timeline-utils'
import { createSignal } from 'solid-js'
import { render } from '@solidjs/web'
import { computeCompressorStaticCurveDb, createDefaultCompressorParams, type CompressorParams } from '@daw-browser/shared'
import { deviceInstanceId } from '@daw-browser/audio-engine/device-tap'
import type { DeviceChainLevels, DeviceLevel } from '@daw-browser/audio-engine/device-tap'

import '~/index.css'
import { formatDeviceDb } from '~/lib/device-value-format'
import Compressor from '~/components/effects/Compressor'
import { createDeviceSignal, DeviceSignalContext, type DeviceTapSource } from '~/components/effects/device-signal'

const scenarios: Record<string, boolean> = {}
const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const effectInstanceId = 'compressor-1'

const levelOf = (peak: number): DeviceLevel => ({ rms: { left: peak / 2, right: peak / 2 }, peak: { left: peak, right: peak } })

const chainOf = (inputPeak: number, reductionDb: number): DeviceChainLevels => ({ stages: [
  { instanceId: deviceInstanceId(effectInstanceId), stageIndex: 0, gainReductionDb: reductionDb, input: levelOf(inputPeak), output: levelOf(inputPeak / 2) },
] })

// Counts the animation frame callbacks that run, the browser's own and the shared frame loop's alike.
let callbacks = 0
const nativeRequest = window.requestAnimationFrame.bind(window)

window.requestAnimationFrame = (callback) => nativeRequest((time) => {
  callbacks++
  callback(time)
})

const run = async () => {
  const compressing: CompressorParams = { ...createDefaultCompressorParams(), thresholdDb: -30, ratio: 4 }
  const [params, setParams] = createSignal(compressing)
  const host = document.createElement('div')
  host.style.cssText = `width:900px;height:${FX_DEVICE_HEIGHT_PX}px;display:flex`
  document.body.append(host)
  const chainListeners = new Set<(levels: DeviceChainLevels | null) => void>()

  const source: DeviceTapSource = {
    subscribeChain: (_trackId, listener) => {
      chainListeners.add(listener)

      return () => { chainListeners.delete(listener) }
    },
    subscribeActivity: () => () => undefined,
  }

  render(() => {
    const signal = createDeviceSignal({ source: () => source, trackId: () => 'track' })

    return (
      <DeviceSignalContext value={signal}>
        <Compressor params={params()} effectInstanceId={effectInstanceId} onChange={(updates) => setParams((previous) => ({ ...previous, ...updates }))} />
      </DeviceSignalContext>
    )
  }, host)
  await nextFrame()
  await nextFrame()

  const clippedLabels = () => [...host.querySelectorAll('button')].flatMap((button) => button.scrollWidth > button.clientWidth ? [button.textContent] : [])
  const makeupLabel = () => host.querySelector('[role="slider"][aria-label="Makeup"]')?.getAttribute('aria-valuetext')
  const panel = host.firstElementChild

  scenarios['the-panel-stays-860-px-wide'] = panel instanceof HTMLElement && panel.getBoundingClientRect().width === 860
  scenarios['no-button-label-is-clipped'] = host.querySelectorAll('button').length > 0 && clippedLabels().length === 0
  scenarios['the-makeup-knob-shows-its-own-value-while-auto-makeup-is-off'] = makeupLabel() === formatDeviceDb(0, 1, true)

  setParams((previous) => ({ ...previous, autoMakeup: true }))
  await nextFrame()
  const applied = -computeCompressorStaticCurveDb(0, compressing)
  scenarios['the-makeup-knob-shows-the-applied-makeup-while-auto-makeup-is-on'] = applied > 0 && makeupLabel() === formatDeviceDb(applied, 1, true)

  // The history polylines: written only while visible, only when their points changed, and filled at once when they become visible.
  const polylines = [...host.querySelectorAll('polyline')]
  const [, inputLine, outputLine, reductionLine] = polylines
  const written = new Map<Node, number>()
  const observer = new MutationObserver((records) => { for (const { target } of records) written.set(target, (written.get(target) ?? 0) + 1) })

  observer.observe(host, { attributes: true, attributeFilter: ['points'], subtree: true })

  // 60 reports of a moving level at the core's pace, then 120 of a held one.
  const report = async (count: number, level: (index: number) => number) => {
    for (let index = 0; index < count; index++) {
      for (const listener of chainListeners) listener(chainOf(level(index), 6))
      await sleep(33)
    }
  }

  await report(60, (index) => 0.2 + 0.5 * Math.abs(Math.sin(index / 5)))
  const transferWrites = [inputLine, outputLine, reductionLine].map((line) => line ? written.get(line) ?? 0 : -1)
  written.clear()
  scenarios['transfer-view-writes-no-history-points'] = transferWrites.every((count) => count === 0)

  const modeButton = (name: string) => [...host.querySelectorAll('button')].find((button) => button.textContent === name)
  modeButton('GR')?.click()
  await nextFrame()
  await nextFrame()
  scenarios['switching-to-gr-draws-the-current-history-at-once'] = (inputLine?.getAttribute('points') ?? '').split(' ').length > 1 && (reductionLine?.getAttribute('points') ?? '').split(' ').length > 1
  written.clear()
  await report(60, (index) => 0.2 + 0.5 * Math.abs(Math.sin(index / 5)))
  scenarios['gr-view-writes-input-polyline-and-not-output'] = (inputLine ? written.get(inputLine) ?? 0 : 0) > 0 && !outputLine?.getAttribute('points')

  modeButton('Output')?.click()
  await nextFrame()
  await nextFrame()
  scenarios['switching-to-output-draws-the-current-history-at-once'] = (outputLine?.getAttribute('points') ?? '').split(' ').length > 1
  written.clear()

  await report(120, () => 0.5)
  written.clear()
  await report(60, () => 0.5)
  scenarios['a-held-tone-writes-no-points'] = [inputLine, outputLine, reductionLine].every((line) => (line ? written.get(line) ?? 0 : -1) === 0)
  observer.disconnect()

  // Reports of a held tone arrive every 33 ms: each costs one frame, and nothing runs between them.
  const beforeHeld = callbacks
  await report(60, () => 0.5)
  scenarios['a-held-tone-costs-at-most-one-frame-per-report'] = callbacks - beforeHeld <= 66

  const framesStop = async () => {
    for (let attempt = 0; attempt < 20; attempt++) {
      const before = callbacks
      await sleep(250)

      if (callbacks === before) return true
    }

    return false
  }

  // Playback pauses: the core goes on reporting, silence now. The trace scrolls out, and then no frame is requested.
  const pausedReports = setInterval(() => { for (const listener of chainListeners) listener(chainOf(0, 0)) }, 33)

  scenarios['the-frame-requests-stop-while-the-core-reports-silence'] = await framesStop()
  clearInterval(pausedReports)
  await report(10, () => 0.5)

  // The core stops reporting the tone: the traces fall to silence, and then no frame is requested.
  for (const listener of chainListeners) listener(null)
  scenarios['the-frame-requests-stop-once-the-traces-are-silent'] = await framesStop()

  Object.defineProperty(window, '__browserFixtureResults', { value: scenarios })
}

void run().catch((error) => { Object.assign(window, { __browserFixtureError: String(error) }) })
