import { expect, test } from 'bun:test'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

test('a freshly imported wav, mp3 and flac shows its waveform without a reload', async () => {
  const { results, data } = await runServedBrowserFixture(new URL('./import-waveform.browser-runtime.tsx', import.meta.url), {
    styled: true,
    viewport: { width: 1600, height: 1200, scale: 1.25 },
  })

  expect({ failed: Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name), data }).toMatchObject({ failed: [] })
  expect(Object.keys(results)).toHaveLength(6)
}, 240_000)
