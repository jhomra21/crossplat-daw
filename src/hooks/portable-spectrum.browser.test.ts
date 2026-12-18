import { expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

const artifact = new URL('../../acceptance-reports/spectrum-shared-core/portable-spectrum-browser.json', import.meta.url)

test('the browser spectrum analyses a track and the master in the core, pushes frames, and stops when nobody listens', async () => {
  const { results, data } = await runServedBrowserFixture(new URL('./portable-spectrum.browser-runtime.ts', import.meta.url))

  await mkdir(new URL('./', artifact), { recursive: true })
  await writeFile(artifact, JSON.stringify({
    change: 'a 440 Hz Synth track beside a silent track played through the portable worklet and WASM core: the track and master spectrum subscriptions, one selection at a time, cleared on pause, and the worklet told to stop when the last subscriber leaves',
    results,
    measurements: data,
  }, null, 2) + '\n')

  expect(Object.entries(results).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([])
}, 120_000)
