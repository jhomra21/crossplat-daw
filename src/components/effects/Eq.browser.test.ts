import { expect, test } from 'bun:test'

import { runBrowserFixture } from '~/test-support/browser-fixture-test-support'

// Ways the EQ spectrum could fail, written before the change:
// - a loop that runs at display rate while frames arrive (it only waited out a grace period before it decayed);
// - a loop that never ends after the last frame, or an idle EQ that still asks for frames;
// - a null frame (pause) that leaves the displayed spectrum frozen instead of letting it fall;
// - a fresh frame that leaves the decay of the previous null running beside it.
test('the EQ draws once per spectrum frame, decays only after a null frame and then stops requesting frames', async () => {
  const results = await runBrowserFixture(new URL('./Eq.browser-runtime.tsx', import.meta.url), { styled: true })
  expect(Object.keys(results).sort()).toEqual([
    'a-fresh-frame-ends-the-decay',
    'a-null-frame-starts-the-decay',
    'an-idle-eq-runs-no-frame-callbacks',
    'frames-that-arrive-cost-at-most-one-callback-each',
    'the-decay-settles-and-requests-no-more-frames',
  ])
  expect(Object.entries(results).filter(([, passed]) => !passed)).toEqual([])
}, 90_000)
