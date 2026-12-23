import { expect, test } from 'bun:test'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

test('paste lands on the track of the clicked lane and selects what it pasted', async () => {
  const { results, data } = await runServedBrowserFixture(new URL('./clip-paste-target.browser-runtime.tsx', import.meta.url), {
    styled: true,
    viewport: { width: 1600, height: 1500 },
  })

  if (Object.values(results).includes(false)) console.log(JSON.stringify(data, null, 1))
  expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  expect(data).toMatchObject({ overlaps: [] })
  expect(Object.keys(results).sort()).toEqual([
    'audio-onto-an-instrument-track-is-refused',
    'clips-of-two-tracks-keep-their-layout-from-the-clicked-lane',
    'copy-pastes-on-the-clicked-lane-and-selects-the-pasted-clip',
    'cut-pastes-on-the-clicked-lane',
    'midi-onto-an-audio-track-is-refused',
    'paste-after-a-click-on-a-clip-of-another-track-lands-at-the-click',
    'paste-on-the-source-lane-still-lands-there',
    'paste-past-the-last-track-is-refused',
    'paste-replaces-what-it-lands-on',
    'stored-clips-never-overlap-at-any-step',
    'the-paste-is-still-there-after-a-reload',
    'time-selection-paste-keeps-the-track-layout-from-the-clicked-lane-and-replaces-its-span',
  ])
}, 600_000)
