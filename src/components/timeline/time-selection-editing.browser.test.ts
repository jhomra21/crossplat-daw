import { mkdir, writeFile } from 'node:fs/promises'
import { expect, test } from 'bun:test'
import { z } from 'zod'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

const reports = new URL('../../../acceptance-reports/time-selection-editing/', import.meta.url)

const cutScenarios = [
  'cut-is-one-undo-step',
  'cut-on-a-frozen-track-is-refused-and-clipboard-keeps-previous-content',
  'cut-range-includes-automation',
  'cut-range-middle-of-clip-leaves-two-clips-and-a-gap',
  'cut-range-over-several-tracks-with-a-gap',
  'cut-selected-clips-with-no-range',
  'cut-then-paste-restores-the-material-at-the-marker',
  'cut-with-only-a-track-selected-does-nothing',
]

const moveScenarios = [
  'click-inside-selection-without-drag-still-selects-the-clip-and-clears-the-range',
  'drag-from-empty-space-inside-the-selection-also-moves-it',
  'drag-inside-selection-moves-only-the-selected-part',
  'drag-onto-itself-by-one-grid-step',
  'drop-at-the-start-position-changes-nothing-and-adds-no-undo-step',
  'drop-onto-an-overlapping-clip-replaces-the-covered-part',
  'edit-made-behind-the-drag-is-respected',
  'escape-during-drag-cancels',
  'move-carries-automation',
  'move-keeps-outer-fades-and-zeroes-cut-edges',
  'move-of-midi-and-audio-keeps-content-offsets',
  'move-on-a-frozen-track-is-refused-with-a-notice-and-the-selection-stays',
  'move-over-several-tracks-keeps-gaps',
  'move-snaps-to-the-grid',
  'selection-follows-the-moved-material',
  'shift-press-inside-selection-still-extends',
  'title-bar-drag-inside-selection-still-moves-the-whole-clip',
  'touch-drag-inside-selection-does-nothing',
  'undo-restores-and-redo-reapplies-in-one-step-each',
  'whole-clip-inside-selection-keeps-its-id',
]

test('a time selection is cut, pasted, dragged and undone like Ableton does', async () => {
  const { results, data } = await runServedBrowserFixture(new URL('./time-selection-editing.browser-runtime.tsx', import.meta.url), {
    styled: true,
    viewport: { width: 1600, height: 1500 },
    shots: { selector: 'html', directory: reports.pathname, sections: ['range-selected', 'after-cut', 'after-paste', 'move-before', 'move-during', 'move-after'] },
  })

  await mkdir(reports, { recursive: true })
  await writeFile(new URL('time-selection-editing.json', reports), `${JSON.stringify({ ...z.record(z.string(), z.unknown()).parse(data), results }, null, 2)}\n`)

  expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  expect(Object.keys(results).sort()).toEqual([...cutScenarios, ...moveScenarios].sort())
}, 600_000)
