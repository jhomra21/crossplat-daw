import { mkdir, writeFile } from 'node:fs/promises'
import { expect, test } from 'bun:test'
import { z } from 'zod'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

const reports = new URL('../../../acceptance-reports/time-selection-editing/', import.meta.url)

test('a time selection is cut, pasted and undone like Ableton does', async () => {
  const { results, data } = await runServedBrowserFixture(new URL('./time-selection-editing.browser-runtime.tsx', import.meta.url), {
    styled: true,
    viewport: { width: 1600, height: 1100 },
    shots: { selector: 'html', directory: reports.pathname, sections: ['range-selected', 'after-cut', 'after-paste'] },
  })

  await mkdir(reports, { recursive: true })
  await writeFile(new URL('time-selection-editing.json', reports), `${JSON.stringify({ ...z.record(z.string(), z.unknown()).parse(data), results }, null, 2)}\n`)

  expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  expect(Object.keys(results).sort()).toEqual([
    'cut-is-one-undo-step',
    'cut-on-a-frozen-track-is-refused-and-clipboard-keeps-previous-content',
    'cut-range-includes-automation',
    'cut-range-middle-of-clip-leaves-two-clips-and-a-gap',
    'cut-range-over-several-tracks-with-a-gap',
    'cut-selected-clips-with-no-range',
    'cut-then-paste-restores-the-material-at-the-marker',
    'cut-with-only-a-track-selected-does-nothing',
  ])
}, 400_000)
