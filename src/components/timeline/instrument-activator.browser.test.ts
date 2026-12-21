import { expect, test } from 'bun:test'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

test('an instrument has an On/Off activator that undoes, redoes and survives a reload', async () => {
  const { results } = await runServedBrowserFixture(new URL('./instrument-activator.browser-runtime.tsx', import.meta.url), { styled: true, viewport: { width: 1600, height: 900 } })

  expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  expect(Object.keys(results)).toHaveLength(6)
}, 240_000)
