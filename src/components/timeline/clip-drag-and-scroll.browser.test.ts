import { expect, test } from 'bun:test'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

test('clips on the shared canvas follow drags, edits by other users, reloads, the keyboard and the theme', async () => {
  const { results, data } = await runServedBrowserFixture(new URL('./clip-drag-and-scroll.browser-runtime.tsx', import.meta.url), {
    styled: true,
    viewport: { width: 1600, height: 1400 },
  })

  if (Object.values(results).includes(false)) console.log(JSON.stringify(data, null, 1))
  expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  expect(Object.keys(results).length).toBe(11)
}, 600_000)
