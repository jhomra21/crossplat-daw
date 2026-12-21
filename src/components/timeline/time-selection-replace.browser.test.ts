import { mkdir, writeFile } from 'node:fs/promises'
import { expect, test } from 'bun:test'
import { z } from 'zod'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

const reports = new URL('../../../acceptance-reports/time-selection-replace/', import.meta.url)

const scenarios = [
  'ctrl-drag-inside-selection-copies-and-replaces',
  'duplicate-onto-following-clips-replaces-them',
  'no-two-clips-overlap-after-any-case',
  'paste-covering-a-whole-clip-deletes-it',
  'paste-onto-a-clip-replaces-the-covered-middle',
  'paste-onto-the-copied-range-does-not-stack-duplicates',
  'paste-over-clip-start-and-over-clip-end-trims',
  'paste-over-several-tracks-replaces-the-whole-span-under-the-gaps',
  'paste-refused-on-a-frozen-track-restores-the-cleared-clips',
  'paste-replace-is-one-undo-step-and-redo-restores-it',
  'paste-replaces-automation-in-the-range',
  'paste-with-nothing-underneath-makes-no-control-commit',
  'releasing-ctrl-before-drop-cancels-the-copy',
]

test('pasted, duplicated and ctrl-dragged material replaces what it lands on', async () => {
  await mkdir(reports, { recursive: true })

  const { results, data } = await runServedBrowserFixture(new URL('./time-selection-replace.browser-runtime.tsx', import.meta.url), {
    styled: true,
    viewport: { width: 1600, height: 3000 },
    screenshot: new URL('replace-after-run.png', reports).pathname,
  })

  await writeFile(new URL('time-selection-replace.json', reports), `${JSON.stringify({ ...z.record(z.string(), z.unknown()).parse(data), results }, null, 2)}\n`)

  expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  expect(Object.keys(results).sort()).toEqual(scenarios)
}, 600_000)
