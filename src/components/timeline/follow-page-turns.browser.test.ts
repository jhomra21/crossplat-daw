import { expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

const artifact = new URL('../../../acceptance-reports/perf-w9-follow/follow-page-turns.json', import.meta.url)

test('Follow turns the page when the playhead leaves the view, and a turn costs bounded work', async () => {
  const { results, data } = await runServedBrowserFixture(new URL('./follow-page-turns.browser-runtime.tsx', import.meta.url), {
    styled: true,
    screenshot: '/tmp/w9-follow-turns.png',
    viewport: { width: 1400, height: 1000 },
  })

  await mkdir(new URL('./', artifact), { recursive: true })
  await writeFile(artifact, JSON.stringify({ results, measured: data }, null, 2) + '\n')

  expect(Object.entries(results).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([])
}, 240_000)
