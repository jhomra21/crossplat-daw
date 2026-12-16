import { expect, test } from 'bun:test'
import { z } from 'zod'
import { runBrowserFixture } from '~/test-support/browser-fixture-test-support'

const clipCanvases = z.array(z.object({ onScreen: z.boolean(), hasCanvas: z.boolean(), drawn: z.boolean() }))

// Waveform canvases cost compositor and allocator memory, so only the lanes in the viewport plus one lane of overscan mount one.
test('after a vertical scroll every on-screen clip has its waveform and canvases stay within one lane of the viewport', async () => {
  const outcome: Record<string, boolean> = {}

  await runBrowserFixture(new URL('./waveform-retained-budget.browser-runtime.tsx', import.meta.url), {
    styled: true,
    served: true,
    viewport: { width: 1400, height: 1000 },
    interact: async (browser) => {
      const evalJson = async (expression: string) => JSON.parse(JSON.parse(await browser('eval', `JSON.stringify(${expression})`)))
      await browser('wait', '--fn', '!!window.__retainedWaveform && performance.now() > 3000')

      // The fixture page does not bound the timeline's height, so it would never scroll vertically.
      await browser('eval', "document.body.style.cssText = 'height:100vh;overflow:hidden'")
      await browser('wait', '--fn', "document.querySelector('[data-timeline-scroll-viewport]').clientHeight < 1000")

      for (const top of [0, 1200, 2400, 600]) {
        await evalJson(`(window.__retainedWaveform.scrollToY(${top}), true)`)
        let clips = clipCanvases.parse(await evalJson('window.__retainedWaveform.clipCanvases()'))

        for (let attempt = 0; attempt < 50 && clips.some((clip) => clip.onScreen && !clip.drawn); attempt += 1) {
          await Bun.sleep(100)
          clips = clipCanvases.parse(await evalJson('window.__retainedWaveform.clipCanvases()'))
        }

        await Bun.sleep(300)
        clips = clipCanvases.parse(await evalJson('window.__retainedWaveform.clipCanvases()'))
        const onScreen = clips.filter((clip) => clip.onScreen)
        const mounted = clips.filter((clip) => clip.hasCanvas)

        outcome[`scrollTop-${top}-every-on-screen-clip-has-a-drawn-canvas`] = onScreen.length > 0 && onScreen.every((clip) => clip.drawn)
        // One 96 px lane of overscan on each side of the viewport.
        outcome[`scrollTop-${top}-canvases-stay-within-one-lane-of-the-viewport`] = mounted.length <= onScreen.length + 2
      }

      await browser('eval', `window.__browserFixtureResults = ${JSON.stringify(outcome)}`)
    },
  })

  expect(Object.keys(outcome)).toHaveLength(8)
  expect(Object.entries(outcome).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([])
}, 240_000)
