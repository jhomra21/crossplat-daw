import { expect, test } from 'bun:test'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

test('consolidate never leaves a merged clip over a clip that was not selected', async () => {
  const { results, data } = await runServedBrowserFixture(new URL('./consolidate-between-clips.browser-runtime.tsx', import.meta.url), {
    styled: true,
    viewport: { width: 1600, height: 1500 },
  })

  if (Object.values(results).includes(false)) console.log(JSON.stringify(data, null, 1))
  expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  expect(data).toMatchObject({ overlaps: [] })
  expect(Object.keys(results).sort()).toEqual([
    'consolidate-of-a-time-selection-takes-the-clips-inside-it',
    'consolidate-of-audio-clips-is-still-refused',
    'consolidate-of-every-clip-in-a-run-merges-them-and-selects-the-result',
    'consolidate-over-a-gap-keeps-the-gap-as-silence',
    'consolidate-with-an-unselected-clip-between-is-refused',
    'stored-clips-never-overlap-at-any-step',
    'the-consolidated-clip-is-still-there-after-a-reload',
  ])
}, 600_000)
