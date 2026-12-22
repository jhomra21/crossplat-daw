import { expect, test } from 'bun:test'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

test('a crossfade plays through the browser worklet as the mix of both clips', async () => {
  const { results, data } = await runServedBrowserFixture(new URL('./crossfade-playback.browser-runtime.tsx', import.meta.url), {
    viewport: { width: 1280, height: 800 },
  })

  console.log(JSON.stringify(data))
  expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  expect(Object.keys(results).sort()).toEqual([
    'playback-reports-no-fault',
    'the-captured-region-matches-the-crossfade-mix',
    'the-outgoing-tail-and-incoming-pre-roll-are-both-heard-in-the-region',
  ])
}, 240_000)
