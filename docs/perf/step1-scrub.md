# Step 1: scrubbing costs what is visible

Status: implemented, **not measured**, and not fully verified. Do not merge until the items under "Not done" are done.

## What changed

1. The device panels, the master sidebar row, the track sidebar and the timeline overlays now receive one object each with a getter per changing field. Before, reading any field rebuilt the whole object and subscribed the reader to every field, including the evaluated automation values that change at each scrub position.
2. A paused locate now only records the position. The paused audio session moves when Play needs it, or when a live note sounds on it. Before, every paused scrub position compiled the audio schedule.

Eager reads left in place:

- `transportProps` reads no playhead or automation value. `playhead-churn.browser.test.ts` counted no rebuild during playback.
- The `viewport` spread in `Timeline.tsx` depends on scroll and zoom, not on the playhead (from reading the code, not measured).
- The per-lane `automation` object in `timeline-workspace.tsx` reads no playhead or evaluated value.

## Checked

- `useTimelinePlayback.test.ts` and `portable-browser-playback-controller.test.ts`: 511 pass, 1 skip, 0 fail. The new paused-locate and live-note tests failed on the old code first.
- `bun run typecheck`: no new errors (96 known). It ran before the last edit to `timeline-workspace.tsx` (`merge(() => props.sidebar, ...)`).
- `playhead-churn.browser.test.ts`: passed with the lid open.
- `automation-follow.browser.test.ts` (new): all 29 claims passed once with the lid open, covering paused scrub, seek, Play from a scrubbed position, scrub while playing, loop and meters, for the master and a track fader, a compressor, a synth and a sampler. That version assumed 150 px/s while the page draws 100 px/s, so its labelled times were 1.5 times too small. The committed version uses 100 px/s and **has not passed in a valid run**.

## Open: possible Play-after-scrub failure

With the corrected scale, Play after a scrub did not advance, and the console showed `[portable-playback] start failed ... Portable playback control request timed out` (3 of 3 runs). All of these runs happened after the lid was closed (23:23, 2026-12-23), so they are invalid and may be a sleep artifact. That is not established. **Run the test with the lid open before anything else.** If it still fails, run it on fc8302aa5 to see whether change 2 causes it.

## Not done

- Lint after the last edits. The last lint run found one spacing error and one reactivity warning; both were edited, neither was re-checked.
- Affected test suites other than the two above.
- Playback models (`origin/tear-models`).
- All before/after measurements (scrub, first audio after Play, idle CPU, memory, zoom, scroll, drag), at any project size. There are no numbers, so no claim that this is faster.
- A valid set of screenshots.
- Desktop native playback: `setPlayhead` still seeks the native session at each locate. Unchanged and not examined.

## Known trade-off to measure

Play after a paused scrub now does the locate that the scrub used to do, so first audio after Play may be later than before.
