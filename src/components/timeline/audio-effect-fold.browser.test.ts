import { expect, test } from 'bun:test'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

test('an audio effect folds to a narrow strip like an instrument and unfolds to its full width', async () => {
  const { results } = await runServedBrowserFixture(new URL('./audio-effect-fold.browser-runtime.tsx', import.meta.url), { styled: true, viewport: { width: 1600, height: 900 } })

  expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  expect(Object.keys(results)).toHaveLength(8)
}, 240_000)
