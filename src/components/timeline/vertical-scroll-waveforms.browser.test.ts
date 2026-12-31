import { expect, test } from 'bun:test'
import { z } from 'zod'
import { DRAWN_ROWS_MARGIN_PX } from '~/lib/timeline-viewport-geometry'
import { runBrowserFixture } from '~/test-support/browser-fixture-test-support'

const paintedClips = z.array(z.object({ onScreen: z.boolean(), drawn: z.boolean() }))

// The canvas costs compositor and allocator memory, so it covers the viewport and a margin, not the whole arrangement.
test('after a vertical scroll every on-screen clip has its waveform and the canvas stays near the size of the viewport', async () => {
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
        let clips = paintedClips.parse(await evalJson('window.__retainedWaveform.paintedClips()'))

        for (let attempt = 0; attempt < 50 && clips.some((clip) => clip.onScreen && !clip.drawn); attempt += 1) {
          await Bun.sleep(100)
          clips = paintedClips.parse(await evalJson('window.__retainedWaveform.paintedClips()'))
        }

        await Bun.sleep(300)
        clips = paintedClips.parse(await evalJson('window.__retainedWaveform.paintedClips()'))
        const onScreen = clips.filter((clip) => clip.onScreen)

        outcome[`scrollTop-${top}-every-on-screen-clip-is-drawn`] = onScreen.length > 0 && onScreen.every((clip) => clip.drawn)
        // A margin on both sides and the step the canvas moves in.
        outcome[`scrollTop-${top}-the-canvas-stays-near-the-size-of-the-viewport`] = z.number().parse(await evalJson('window.__retainedWaveform.canvasOverscanPx()')) <= 2.5 * DRAWN_ROWS_MARGIN_PX
      }

      await browser('eval', `window.__browserFixtureResults = ${JSON.stringify(outcome)}`)
    },
  })

  expect(Object.keys(outcome)).toHaveLength(8)
  expect(Object.entries(outcome).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([])
}, 240_000)
