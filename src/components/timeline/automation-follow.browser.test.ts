import { expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { runBrowserFixture } from '~/test-support/browser-fixture-test-support'

const artifacts = new URL('../../../acceptance-reports/perf-step1-scrub/', import.meta.url)

// The default zoom of a new project.
const PX_PER_SEC = 100

// Each automated control ramps upwards from 0 s to 4 s.
const rows = [
  { name: 'mixer-master', select: undefined, control: 'Master volume' },
  { name: 'mixer-track', select: '2: Audio', control: 'Track 2 volume' },
  { name: 'effect-compressor', select: '2: Audio', control: 'Thresh' },
  { name: 'synth', select: '3: Keys', control: 'Cutoff' },
  { name: 'instrument-sampler', select: '4: Sampler', control: 'Frequency' },
]

const pointSchema = z.object({ x: z.number(), y: z.number() })

test('mixer, effect, synth and instrument controls follow automation through scrub, seek, Play and loop', async () => {
  const outcome: Record<string, boolean> = {}
  const measured: Record<string, number | string> = {}
  await mkdir(artifacts, { recursive: true })

  await runBrowserFixture(new URL('./automation-follow.browser-runtime.tsx', import.meta.url), {
    styled: true,
    served: true,
    viewport: { width: 1600, height: 1000 },
    interact: async (browser) => {
      const evalJson = async (expression: string) => JSON.parse(JSON.parse(await browser('eval', `JSON.stringify(${expression})`)))
      const number = async (expression: string) => z.coerce.number().parse(await evalJson(expression))
      await browser('wait', '--fn', '!!window.__browserFixtureReady && performance.now() > 3000')

      const value = (control: string) => number(`(() => { const element = document.querySelector('[role=slider][aria-label="${control}"], input[aria-label="${control}"]'); return element.getAttribute('aria-valuenow') ?? element.value })()`)
      const playhead = () => number(`document.querySelector('[aria-label="Playhead position"]').getAttribute('aria-valuenow')`)
      // A point in the lower half of the ruler, which scrubs even while the loop brace is shown in the upper half.
      const ruler = async (sec: number) => pointSchema.parse(await evalJson(`(() => { const box = document.querySelector('[aria-label="Playhead position"]').parentElement.getBoundingClientRect(); return { x: Math.round(box.left + ${sec * PX_PER_SEC}), y: Math.round(box.top + box.height * 0.8) } })()`))
      const moveTo = async (sec: number) => { const point = await ruler(sec); await browser('mouse', 'move', String(point.x), String(point.y)) }
      const press = async (sec: number) => { await moveTo(sec); await browser('mouse', 'down') }
      const release = () => browser('mouse', 'up')
      const seek = async (sec: number) => { await press(sec); await release() }
      const settle = () => Bun.sleep(150)
      const meterLevel = () => number(`Math.max(0, ...[...document.querySelectorAll('.bg-meter-safe')].map((bar) => Number(/scaleY\\(([^)]+)\\)/.exec(bar.style.transform)?.[1] ?? 0)))`)

      await browser('click', '[aria-label="Expand master"]')

      for (const row of rows) {
        if (row.select) await browser('click', `[aria-label="Select track ${row.select}"]`)
        await settle()
        const check = (claim: string, ok: boolean) => { outcome[`${row.name}: ${claim}`] = ok }

        const record = async (label: string) => {
          const read = await value(row.control)
          measured[`${row.name}: ${label}`] = read

          return read
        }

        await seek(0)
        await settle()
        const atStart = await record('value at 0 s')

        // Paused scrub: read while the button is still held.
        await press(0.5)
        await moveTo(1)
        await settle()
        const atOne = await record('paused scrub at 1 s')
        await moveTo(3)
        await settle()
        const atThree = await record('paused scrub at 3 s')
        await browser('screenshot', new URL(`${row.name}-paused-scrub-3s.png`, artifacts).pathname)
        await moveTo(1)
        await settle()
        const backAtOne = await record('paused scrub back at 1 s')
        await release()
        check('follows a paused scrub', atOne > atStart && atThree > atOne && backAtOne === atOne)

        await seek(2)
        await settle()
        const atTwo = await record('seek to 2 s')
        check('follows a seek', atTwo > atOne && atTwo < atThree)

        // Play from a scrubbed position.
        await press(0.5)
        await moveTo(1)
        await release()
        await browser('press', 'Space')
        await Bun.sleep(300)
        const firstPlayhead = await playhead()
        const first = await record('playing, first read')
        await Bun.sleep(500)
        const second = await record('playing, 500 ms later')
        check('Play starts at the scrubbed position', firstPlayhead >= 1 && firstPlayhead < 2.2)
        check('follows during playback', first >= atOne && second > first)

        if (row.select === '2: Audio') check('meters move during playback', await meterLevel() > 0)

        // Scrub while playing.
        await press(2.5)
        await moveTo(3)
        await release()
        await settle()
        const jumped = await record('playing, scrubbed to 3 s')
        const afterScrub = await playhead()
        await Bun.sleep(300)
        check('follows a scrub while playing', jumped >= atThree && afterScrub >= 3 && await playhead() > afterScrub)
        await browser('screenshot', new URL(`${row.name}-playing-after-scrub.png`, artifacts).pathname)
        await browser('click', 'button[aria-label="Stop"]')
        await settle()
      }

      // Loop: playback wraps from the loop end back to its start, and the control wraps with it.
      await browser('click', '[aria-label="Select track 2: Audio"]')
      await browser('click', 'button[aria-label="Loop region"]')
      const loop = z.string().parse(await evalJson(`document.querySelector('[aria-label^="Loop region, "]').getAttribute('aria-label')`))
      measured['loop region'] = loop
      await seek(7)
      await browser('press', 'Space')
      const samples: { playhead: number; threshold: number }[] = []

      for (let read = 0; read < 20; read++) {
        samples.push({ playhead: await playhead(), threshold: await value('Thresh') })
        await Bun.sleep(250)
      }

      const wrap = samples.findIndex((sample, index) => index > 0 && sample.playhead < samples[index - 1]!.playhead)
      measured['loop samples'] = JSON.stringify(samples)
      outcome['loop: playback wraps and the control follows it back'] = samples[0]!.playhead >= 7 && samples[0]!.playhead < 8 && wrap > 0 && samples[wrap]!.threshold < samples[wrap - 1]!.threshold
      await browser('click', 'button[aria-label="Stop"]')
      await browser('eval', `window.__browserFixtureResults = ${JSON.stringify(outcome)}`)
    },
  })

  await writeFile(new URL('automation-follow.json', artifacts), JSON.stringify({ results: outcome, measured }, null, 2) + '\n')

  expect(Object.entries(outcome).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([])
}, 170_000)
