import { expect, test } from 'bun:test'
import { mkdir } from 'node:fs/promises'
import { z } from 'zod'
import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

const reportDirectory = new URL('../../../acceptance-reports/perf-w1-meters/', import.meta.url).pathname

test('30 tracks and the master meter at the host rate write few DOM mutations and end on their levels', async () => {
  await mkdir(reportDirectory, { recursive: true })

  const { results, data } = await runServedBrowserFixture(new URL('./track-meter-frames.browser-runtime.tsx', import.meta.url), {
    styled: true,
    viewport: { width: 800, height: 1300 },
    screenshots: { [`${reportDirectory}track-meters.png`]: 'body' },
  })

  await Bun.write(`${reportDirectory}meter-mutations.json`, JSON.stringify({ results, data: z.json().parse(data) }, null, 2))

  expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
}, 180_000)
