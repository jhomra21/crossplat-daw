import { expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { runBrowserFixture } from '~/test-support/browser-fixture-test-support'

const artifact = new URL('../../../acceptance-reports/perf-w3-waveform-budget/waveform-retained-budget.json', import.meta.url)

const numbers = z.record(z.string(), z.number())

const BUDGET_BYTES = 16 * 1024 * 1024
const PLAY_MS = 30_000
const SAMPLE_MS = 2_000

test('Follow playback over 30 clips keeps retained waveform bytes within the budget and a return to a recently seen view does not miss', async () => {
  const outcome: Record<string, boolean> = {}
  const measured: Record<string, number | null> = {}

  await runBrowserFixture(new URL('./waveform-retained-budget.browser-runtime.tsx', import.meta.url), {
    styled: true,
    served: true,
    screenshot: '/tmp/w3-retained-waveform.png',
    viewport: { width: 1400, height: 1000 },
    interact: async (browser) => {
      const evalJson = async (expression: string) => JSON.parse(JSON.parse(await browser('eval', `JSON.stringify(${expression})`)))
      // A first launch of a fresh browser profile reloads the page about a second in, which discards the fixture.
      await browser('wait', '--fn', '!!window.__retainedWaveform && performance.now() > 3000')
      const gauges = async () => numbers.parse(await evalJson('window.__retainedWaveform.gauges()'))
      const counters = async () => numbers.parse(await evalJson('window.__retainedWaveform.counters()'))

      const settled = async () => {
        for (let attempt = 0; attempt < 100 && ((await counters())['waveform.requests-pending'] ?? 0) !== 0; attempt += 1) await Bun.sleep(100)
      }

      const scrollTo = async (sec: number) => {
        for (let attempt = 0; attempt < 40 && Math.abs(z.number().parse(await evalJson('window.__retainedWaveform.visibleStartSec()')) - sec) > 0.002; attempt += 1) {
          await evalJson(`(window.__retainedWaveform.scrollStepTowardSec(${sec}), true)`)
          await Bun.sleep(30)
        }
      }

      await settled()
      await browser('press', 'Space')

      let worstUnpinned = 0
      let peakRetained = 0
      let playheadSec = 0
      let seenAt = 0

      for (let elapsed = 0; elapsed < PLAY_MS; elapsed += SAMPLE_MS) {
        await Bun.sleep(SAMPLE_MS)
        const sample = await gauges()
        const retained = sample['waveform.retained-bytes'] ?? Number.NaN
        const pinned = sample['waveform.retained-pinned-bytes'] ?? Number.NaN

        peakRetained = Math.max(peakRetained, retained)
        worstUnpinned = Math.max(worstUnpinned, retained - pinned)

        // The view Follow showed a few seconds before the end is the one the return check scrolls back to.
        if (elapsed === PLAY_MS - 3 * SAMPLE_MS) seenAt = z.number().parse(await evalJson('window.__retainedWaveform.visibleStartSec()'))
      }

      playheadSec = z.number().parse(await evalJson('window.__retainedWaveform.playhead()'))
      await browser('press', 'Space')
      await settled()

      // Visit the view once (it may land a pixel off the one Follow showed), move a page away, then come back to it.
      await scrollTo(seenAt)
      await settled()
      await scrollTo(seenAt + 10)
      await settled()
      const before = (await counters())['waveform.cache-misses'] ?? 0

      await scrollTo(seenAt)
      await Bun.sleep(1500)
      await settled()
      const returnMisses = ((await counters())['waveform.cache-misses'] ?? 0) - before

      // Sweep the whole source: the bytes must hold however much of it was seen. What is evicted at the budget is checked in
      // useClipWaveformViewModel.browser-test.ts, because the stored peaks of this whole project are smaller than the budget.
      for (let sec = 0; sec <= 100; sec += 5) {
        await scrollTo(sec)
        await Bun.sleep(150)
        await settled()
        const sample = await gauges()

        peakRetained = Math.max(peakRetained, sample['waveform.retained-bytes'] ?? Number.NaN)
        worstUnpinned = Math.max(worstUnpinned, (sample['waveform.retained-bytes'] ?? Number.NaN) - (sample['waveform.retained-pinned-bytes'] ?? Number.NaN))
      }

      Object.assign(measured, {
        budgetBytes: BUDGET_BYTES,
        peakRetainedBytes: peakRetained,
        worstUnpinnedBytes: worstUnpinned,
        playheadSec,
        returnViewStartSec: seenAt,
        returnCacheMisses: returnMisses,
        mountedClips: z.number().parse(await evalJson('window.__retainedWaveform.mountedClips()')),
      })
      Object.assign(outcome, {
        'the-retained-bytes-gauge-is-published': Number.isFinite(peakRetained) && peakRetained > 0,
        'the-playhead-moved-through-several-views': playheadSec > 15,
        'unpinned-retained-bytes-stay-within-the-budget': worstUnpinned <= BUDGET_BYTES,
        'returning-to-a-recently-seen-view-does-not-miss': returnMisses === 0,
      })
      await browser('eval', `window.__browserFixtureResults = ${JSON.stringify(outcome)}`)
    },
  })

  await mkdir(new URL('./', artifact), { recursive: true })
  await writeFile(artifact, JSON.stringify({ playMs: PLAY_MS, results: outcome, measured }, null, 2) + '\n')

  expect(Object.entries(outcome).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([])
}, 240_000)
