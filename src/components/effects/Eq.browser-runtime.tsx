import { FX_DEVICE_HEIGHT_PX } from '~/lib/timeline-utils'
import { createSignal } from 'solid-js'
import { render } from '@solidjs/web'
import { ColorModeProvider } from '@kobalte/core/color-mode'
import type { SpectrumFrame } from '@daw-browser/audio-engine/audio-engine'
import { createDefaultEqParams } from '@daw-browser/shared'

import '~/index.css'
import Eq from '~/components/effects/Eq'
import { AppPreferencesProvider } from '~/context/app-preferences'
import { defaultAppPreferences } from '~/lib/preferences/app-preferences'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const toneFrame = (): SpectrumFrame => ({ data: new Float32Array(512).fill(0.5), sampleRate: 48_000 })

const run = async () => {
  const scenarios: Record<string, boolean> = {}
  // Counts the animation frame callbacks that run; the browser's own are counted too, which is the point.
  let callbacks = 0
  const nativeRequest = window.requestAnimationFrame.bind(window)

  window.requestAnimationFrame = (callback) => nativeRequest((time) => {
    callbacks++
    callback(time)
  })

  const [frame, setFrame] = createSignal<SpectrumFrame | null>(null)
  const host = document.createElement('div')
  host.style.cssText = `width:800px;height:${FX_DEVICE_HEIGHT_PX}px;display:flex;overflow:hidden`
  document.body.append(host)
  render(() => (
    <ColorModeProvider>
      <AppPreferencesProvider initialPreferences={defaultAppPreferences}>
        <Eq params={createDefaultEqParams()} onBandChange={() => {}} spectrumData={frame()} />
      </AppPreferencesProvider>
    </ColorModeProvider>
  ), host)
  await sleep(500)

  const callbacksDuring = async (work: () => Promise<void>) => {
    const before = callbacks
    await work()

    return callbacks - before
  }

  scenarios['an-idle-eq-runs-no-frame-callbacks'] = await callbacksDuring(() => sleep(500)) === 0

  // Frames arrive at the analyser's pace, about 30 a second; each one is drawn once, with no loop between them.
  const flowing = await callbacksDuring(async () => {
    for (let index = 0; index < 20; index++) {
      setFrame(toneFrame())
      await sleep(33)
    }
  })

  scenarios['frames-that-arrive-cost-at-most-one-callback-each'] = flowing > 0 && flowing <= 22

  // A null frame (the transport paused) lets the displayed spectrum decay, then the callbacks stop.
  setFrame(null)
  scenarios['a-null-frame-starts-the-decay'] = await callbacksDuring(() => sleep(200)) > 2

  let settledAfter = 0

  for (; settledAfter < 20; settledAfter++) {
    if (await callbacksDuring(() => sleep(250)) === 0) break
  }

  scenarios['the-decay-settles-and-requests-no-more-frames'] = settledAfter < 20 && await callbacksDuring(() => sleep(500)) === 0

  // A fresh frame during a decay ends it: only that frame's own draw is left.
  setFrame(toneFrame())
  await sleep(100)
  setFrame(null)
  await sleep(60)
  setFrame(toneFrame())
  await sleep(50)
  scenarios['a-fresh-frame-ends-the-decay'] = await callbacksDuring(() => sleep(400)) === 0

  Object.defineProperty(window, '__browserFixtureResults', { value: scenarios })
}

void run().catch((error) => { Object.assign(window, { __browserFixtureError: String(error) }) })
