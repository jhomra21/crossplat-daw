import { expect, test } from 'bun:test'
import { z } from 'zod'
import { runBrowserFixture } from '~/test-support/browser-fixture-test-support'

type Browser = (...args: string[]) => Promise<string>

type Sample = z.infer<typeof readingSchema>['samples'][number]

// Every change of the Arrangement Position readout, as the page showed it: a mutation observer sees each DOM write, so a wrong beat
// shown for one frame is recorded, which a timer sampling the readout could miss.
const RECORDER = `(() => {
  const group = document.querySelector('[aria-label="Arrangement position"]')
  const field = (name) => Number(group.querySelector('[aria-label="Arrangement position ' + name + '"]').getAttribute('aria-valuenow'))
  const beats = () => (field('bars') - 1) * 4 + (field('beats') - 1) + (field('sixteenths') - 1) / 4
  window.__positionSamples = []
  new MutationObserver(() => window.__positionSamples.push({ at: performance.now(), beats: beats() }))
    .observe(group, { attributes: true, characterData: true, childList: true, subtree: true })
})()`

const LOOP_START_BEAT = 12
const LOOP_END_BEAT = 24

// A readout one frame later is a fraction of a beat ahead at these tempos; the wrong beats this guards against are 3 or more away.
const MAX_STEP_BEATS = 1.5
const MAX_DROP_BEATS = 0.3

const readingSchema = z.object({ samples: z.array(z.object({ at: z.number(), beats: z.number() })), playing: z.boolean() })

const read = async (browser: Browser) => readingSchema.parse(JSON.parse(JSON.parse(await browser('eval', 'JSON.stringify({ samples: window.__positionSamples, playing: [...document.querySelectorAll(\'button[aria-label="Pause"]\')].some(button => button.getClientRects().length > 0) })'))))

const tempoIs = async (browser: Browser, bpm: number) => {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await browser('eval', `document.querySelector('input[inputmode="numeric"]')?.value === '${bpm}'`) === 'true') return true
    await Bun.sleep(50)
  }

  return false
}

// The readout steps with the playhead; a loop wrap is the one allowed way back.
const discontinuities = (samples: Sample[]) => samples.flatMap((sample, index) => {
  const previous = samples[index - 1]

  if (!previous) return []
  const step = sample.beats - previous.beats
  const wrapped = step < 0 && previous.beats >= LOOP_END_BEAT - MAX_STEP_BEATS && sample.beats <= LOOP_START_BEAT + MAX_STEP_BEATS

  return !wrapped && (step < -MAX_DROP_BEATS || step > MAX_STEP_BEATS) ? [`${previous.beats} -> ${sample.beats} (${Math.round(sample.at - previous.at)} ms)`] : []
})

test('the arrangement position stays continuous in musical time when the tempo changes during playback', async () => {
  const outcome: Record<string, boolean> = {}
  const flips: Record<string, string[]> = {}

  await runBrowserFixture(new URL('./tempo-follow.browser-runtime.tsx', import.meta.url), {
    styled: true,
    served: true,
    viewport: { width: 1400, height: 1000 },
    interact: async (browser) => {
      await browser('eval', RECORDER)
      await browser('press', 'Space')

      for (let attempt = 0; attempt < 200; attempt++) {
        const { samples, playing } = await read(browser)

        if (playing && (samples.at(-1)?.beats ?? 0) >= LOOP_START_BEAT) break
        await Bun.sleep(50)
      }

      // Both directions: the wrong beat is the old seconds under the new tempo, so it falls when the tempo slows and rises when it speeds up.
      for (const bpm of [90, 150]) {
        const first = (await read(browser)).samples.length
        await browser('fill', 'input[inputmode="numeric"]', String(bpm))
        await browser('press', 'Enter')
        outcome[`tempo-${bpm}-applied`] = await tempoIs(browser, bpm)
        // Past the change: the settled state is sampled after the playhead has run on for a moment.
        await browser('wait', '--fn', `window.__positionSamples.length > ${first + 8}`)
        const { samples, playing } = await read(browser)
        flips[String(bpm)] = discontinuities(samples.slice(Math.max(0, first - 1)))
        outcome[`tempo-${bpm}-keeps-playing`] = playing
        outcome[`tempo-${bpm}-position-is-continuous`] = flips[String(bpm)]?.length === 0
        await browser('eval', 'document.activeElement?.blur()')
      }

      await browser('eval', `window.__browserFixtureResults = ${JSON.stringify(outcome)}`)
    },
  })

  expect(flips).toEqual({ '90': [], '150': [] })
  expect(Object.entries(outcome).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([])
}, 300_000)
