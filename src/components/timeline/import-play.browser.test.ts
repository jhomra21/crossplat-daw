import { expect, test } from 'bun:test'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

// File > Import Audio Files on a new local project, then Play: the imported file must play without a reload.
for (const format of ['mp3', 'wav']) {
  test(`an imported ${format} file plays right after the import`, async () => {
    const { results, data } = await runServedBrowserFixture(new URL(`./import-play-${format}.browser-runtime.tsx`, import.meta.url), {
      styled: true,
      viewport: { width: 1280, height: 900 },
    })

    console.log(JSON.stringify(data))
    expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  }, 240_000)
}
