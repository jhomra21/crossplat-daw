import { expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { runBrowserFixture } from '~/test-support/browser-fixture-test-support'

const artifact = new URL('../../../acceptance-reports/perf-w7-solid-churn/playhead-churn.json', import.meta.url)

const countersSchema = z.record(z.string(), z.number())

// The fixture zooms to 300 px a second, so the playhead reaches the right edge of the first view within this time.
const PLAY_MS = 5000

test('the playhead does not rebuild the transport or panels models, and Follow still turns the page at the right edge', async () => {
  const outcome: Record<string, boolean> = {}
  const measured: Record<string, number | null> = {}

  await runBrowserFixture(new URL('./playhead-churn.browser-runtime.tsx', import.meta.url), {
    styled: true,
    served: true,
    screenshot: '/tmp/w7-churn.png',
    viewport: { width: 1400, height: 1000 },
    interact: async (browser) => {
      const evalJson = async (expression: string) => JSON.parse(JSON.parse(await browser('eval', `JSON.stringify(${expression})`)))
      // A first launch of a fresh browser profile reloads the page about a second in, which discards the fixture; wait for a page old
      // enough to be past that reload.
      await browser('wait', '--fn', '!!window.__playheadChurn && performance.now() > 3000')
      const counters = async () => countersSchema.parse(await evalJson('window.__playheadChurn.counters()'))
      const startedAtView = z.object({ left: z.number(), right: z.number() }).parse(await evalJson('({ left: window.__playheadChurn.handleLeft(), right: window.__playheadChurn.rulerRight() })'))

      await browser('press', 'Space')

      // Count from the first frame of playback; the driver waits for the transport to move, the product code under test never polls.
      for (let attempt = 0; attempt < 100 && z.number().parse(await evalJson('window.__playheadChurn.playhead()')) === 0; attempt++) await Bun.sleep(50)
      const before = await counters()

      await Bun.sleep(PLAY_MS)

      const during = await counters()
      const playhead = z.number().parse(await evalJson('window.__playheadChurn.playhead()'))
      const left = z.number().nullable().parse(await evalJson('window.__playheadChurn.handleLeft()'))
      const right = z.number().nullable().parse(await evalJson('window.__playheadChurn.rulerRight()'))
      const evaluations = (owner: string) => (during[owner] ?? 0) - (before[owner] ?? 0)

      Object.assign(measured, { playheadSec: playhead, transportEvaluations: evaluations('timeline.transport-props'), panelsEvaluations: evaluations('timeline.panels-props'), firstViewLeftPx: startedAtView.left, firstViewRightPx: startedAtView.right, handleLeftPx: left, rulerRightPx: right })
      Object.assign(outcome, {
        'transport-model-is-not-rebuilt-by-the-playhead': evaluations('timeline.transport-props') === 0,
        'panels-model-is-not-rebuilt-by-the-playhead': evaluations('timeline.panels-props') === 0,
        // The view is narrower than the playhead's path: without Follow the handle would sit past the ruler's right edge.
        'the-playhead-passed-the-first-view': playhead * 300 > startedAtView.right - startedAtView.left,
        'follow-keeps-the-playhead-inside-the-view': left !== null && right !== null && left >= startedAtView.left - 1 && left <= right,
      })
      await browser('eval', `window.__browserFixtureResults = ${JSON.stringify(outcome)}`)
    },
  })

  await mkdir(new URL('./', artifact), { recursive: true })
  await writeFile(artifact, JSON.stringify({ playMs: PLAY_MS, results: outcome, measured }, null, 2) + '\n')

  expect(Object.entries(outcome).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([])
}, 120_000)
