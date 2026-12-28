import { mkdir, writeFile } from 'node:fs/promises'
import { expect, test } from 'bun:test'
import { z } from 'zod'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

const reports = new URL('../../../acceptance-reports/range-edit-semantics/', import.meta.url)

const scenarios = [
  'cross-track-clip-drop-replaces-and-undoes',
  'ctrl-range-copy-lands-new-clips-and-keeps-the-source',
  'ctrl-range-copy-onto-a-clip-overwrites-it',
  'duplicate-range-then-drag-clip-over-a-clip-leaves-nothing-under',
  'duplicate-range-then-drag-selection-over-a-clip-leaves-nothing-under',
  'duplicate-whole-clips-never-overlap',
  'multi-clip-drop-never-cuts-its-own-clips',
  'multi-track-time-selection-replaces-the-span-on-an-empty-track',
  'no-two-clips-overlap-anywhere',
  'paste-whole-clips-never-overlap',
  'range-copy-key-follows-the-platform',
  'range-drag-dropped-at-the-origin-stays-separate',
  'range-move-away-and-back-stays-separate',
  'time-selection-ctrl-copy-replaces-its-whole-span',
  'time-selection-duplicate-replaces-its-whole-span',
  'time-selection-move-replaces-its-whole-span',
  'time-selection-paste-replaces-its-whole-span',
  'whole-clip-drag-and-ctrl-copy-leave-nothing-under',
  'whole-clip-drop-never-cuts-itself',
  'whole-clip-drop-trims-the-target-and-one-undo-restores',
]

test('a moved, copied or duplicated range lands as its own clips and never stacks', async () => {
  await mkdir(reports, { recursive: true })

  const { results, data } = await runServedBrowserFixture(new URL('./range-edit-semantics.browser-runtime.tsx', import.meta.url), {
    styled: true,
    viewport: { width: 1600, height: 3000 },
    screenshot: new URL('range-edit-semantics-after-run.png', reports).pathname,
  })

  await writeFile(new URL('range-edit-semantics.json', reports), `${JSON.stringify({ ...z.record(z.string(), z.unknown()).parse(data), results }, null, 2)}\n`)

  expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  expect(Object.keys(results).sort()).toEqual(scenarios)
}, 600_000)
