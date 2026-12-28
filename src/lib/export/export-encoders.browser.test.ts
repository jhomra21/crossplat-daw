import { expect, test } from 'bun:test'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

test('FLAC and MP3 export through the real encoder and decode back to the exported audio', async () => {
  const { results, data } = await runServedBrowserFixture(new URL('./export-encoders.browser-runtime.ts', import.meta.url))
  console.log(JSON.stringify(data))
  expect({ failed: Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name) }).toEqual({ failed: [] })
}, 180_000)
