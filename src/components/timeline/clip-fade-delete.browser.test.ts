import { expect, test } from 'bun:test'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

test('Delete or Backspace on a focused fade handle resets that fade, undoably, and deletes nothing', async () => {
  const { results } = await runServedBrowserFixture(new URL('./clip-fade-delete.browser-runtime.tsx', import.meta.url), { styled: true, viewport: { width: 1600, height: 1000 } })

  expect(results).toEqual({
    'delete-resets-the-fade-in-and-keeps-the-clip': true,
    'backspace-resets-the-fade-out-without-a-track-dialog': true,
    'one-undo-restores-the-fade': true,
  })
}, 240_000)
