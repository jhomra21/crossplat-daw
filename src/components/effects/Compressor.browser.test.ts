import { mkdir } from 'node:fs/promises'
import { expect, test } from 'bun:test'

import { runBrowserFixture } from '~/test-support/browser-fixture-test-support'

const artifacts = '/tmp/compressor-e2e'

test('the Compressor panel keeps every button label whole in 860 px and shows the Makeup that Auto Makeup applies', async () => {
  await mkdir(artifacts, { recursive: true })
  const results = await runBrowserFixture(new URL('./Compressor.browser-runtime.tsx', import.meta.url), { screenshot: `${artifacts}/compressor-device.png`, styled: true })
  expect(Object.keys(results).sort()).toEqual([
    'a-held-tone-costs-at-most-one-frame-per-report',
    'a-held-tone-writes-no-points',
    'gr-view-writes-input-polyline-and-not-output',
    'no-button-label-is-clipped',
    'switching-to-gr-draws-the-current-history-at-once',
    'switching-to-output-draws-the-current-history-at-once',
    'the-frame-requests-stop-once-the-traces-are-silent',
    'the-frame-requests-stop-while-the-core-reports-silence',
    'the-makeup-knob-shows-its-own-value-while-auto-makeup-is-off',
    'the-makeup-knob-shows-the-applied-makeup-while-auto-makeup-is-on',
    'the-panel-stays-860-px-wide',
    'transfer-view-writes-no-history-points',
  ])
  expect(Object.entries(results).filter(([, passed]) => !passed)).toEqual([])
}, 90_000)
