import { expect, test } from 'bun:test'
import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

test('a track silenced by another track\'s Solo shows no meter level in the browser engine, and shows it again when Solo ends', async () => {
  const { results } = await runServedBrowserFixture(new URL('./portable-solo-meters.browser-runtime.ts', import.meta.url))

  expect(Object.entries(results).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([])
}, 120_000)
