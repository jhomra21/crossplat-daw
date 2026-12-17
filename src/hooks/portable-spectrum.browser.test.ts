import { expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

const artifacts = '/tmp/portable-spectrum-browser'

test('the browser spectrum reads the portable session output on the master and asks for nothing where it has no source', async () => {
  const { results, data } = await runServedBrowserFixture(new URL('./portable-spectrum.browser-runtime.ts', import.meta.url))

  await mkdir(artifacts, { recursive: true })
  await writeFile(`${artifacts}/results.json`, JSON.stringify({ results, measurements: data }, null, 2))
  expect(Object.entries(results).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([])
}, 120_000)
