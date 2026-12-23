import { expect, test } from 'bun:test'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

test('loading Pluck Arp is one undo step and redo restores the same chain', async () => {
  const { results } = await runServedBrowserFixture(new URL('./instrument-preset-history.browser-runtime.tsx', import.meta.url), { styled: true, viewport: { width: 1600, height: 900 } })

  expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  expect(Object.keys(results)).toHaveLength(5)
}, 240_000)
