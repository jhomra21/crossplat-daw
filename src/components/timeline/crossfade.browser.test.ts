import { expect, test } from 'bun:test'

import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

const scenarios = [
  'a-fresh-repository-holds-the-crossfade',
  'clips-with-no-audio-beyond-their-edges-are-refused',
  'crossfade-replaces-both-clips-own-fade-handles',
  'delete-is-one-undo-step',
  'delete-on-a-crossfade-handle-removes-only-the-crossfade',
  'delete-on-a-plain-fade-handle-resets-it-without-deleting-the-clip',
  'drag-fade-in-start-over-the-previous-clip-makes-a-crossfade',
  'drag-fade-out-end-over-the-next-clip-makes-a-crossfade',
  'end-handle-drag-resizes-the-crossfade',
  'frozen-track-crossfade-is-refused',
  'mac-shortcut-crossfades-the-selected-span',
  'moving-a-clip-away-deactivates-the-crossfade-and-undo-restores-it',
  'range-inside-one-clip-is-refused',
  'range-is-clamped-to-the-audio-beyond-the-edges',
  'range-over-a-clip-start-makes-a-plain-fade-in',
  'slope-handle-drag-changes-the-curve',
  'stored-rows-never-overlap',
  'undo-is-one-step-and-redo-reapplies',
  'windows-shortcut-crossfades-the-selected-span',
]

test('adjacent audio clips are crossfaded by dragging fade handles or by Create Fade/Crossfade', async () => {
  const { results, data } = await runServedBrowserFixture(new URL('./crossfade.browser-runtime.tsx', import.meta.url), {
    styled: true,
    viewport: { width: 1600, height: 1500 },
  })

  console.log(JSON.stringify(data))
  expect(Object.entries(results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  expect(Object.keys(results).sort()).toEqual(scenarios)
}, 600_000)
