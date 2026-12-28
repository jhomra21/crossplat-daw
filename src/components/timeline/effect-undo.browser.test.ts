import { expect, test } from 'bun:test'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

test('Undo and Redo reverse an effect On/Off and a knob drag as their own steps and never remove the device', async () => {
  const { results } = await runServedBrowserFixture(new URL('./effect-undo.browser-runtime.tsx', import.meta.url), { styled: true, viewport: { width: 1280, height: 900 } })

  expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  expect(Object.keys(results).length).toBe(22)
}, 240_000)
