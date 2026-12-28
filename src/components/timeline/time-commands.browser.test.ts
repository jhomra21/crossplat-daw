import { mkdir, writeFile } from 'node:fs/promises'
import { expect, test } from 'bun:test'
import { z } from 'zod'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

const reports = new URL('../../../acceptance-reports/time-commands/', import.meta.url)

const scenarios = [
  'context-menu-shortcuts-use-platform-names',
  'copy-time-then-paste-time',
  'cut-time-then-paste-time',
  'delete-time-mac',
  'delete-time-windows',
  'duplicate-time-mac',
  'duplicate-time-windows',
  'edit-menu-states-and-click',
  'insert-silence-mac',
  'insert-silence-windows',
  'lane-menu-states-and-click',
  'time-commands-do-nothing-without-a-selection',
]

test('the time commands ripple every track, in one undo step each', async () => {
  const { results, data } = await runServedBrowserFixture(new URL('./time-commands.browser-runtime.tsx', import.meta.url), {
    styled: true,
    viewport: { width: 1600, height: 1000 },
  })

  await mkdir(reports, { recursive: true })
  await writeFile(new URL('time-commands.json', reports), JSON.stringify({ ...z.record(z.string(), z.unknown()).parse(data), results }, null, 2) + '\n')

  expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  expect(Object.keys(results).sort()).toEqual(scenarios)
}, 900_000)
