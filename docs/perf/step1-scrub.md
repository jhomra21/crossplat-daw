# Step 1: scrubbing costs what is visible

Status: implemented and non-browser checks pass; **not measured**, browser proof incomplete. Do not merge until the items under "Not done" are done.

## What changed

1. The device panels, the master sidebar row, the track sidebar and the timeline overlays now receive one object each with a getter per changing field. Before, reading any field rebuilt the whole object and subscribed the reader to every field, including the evaluated automation values that change at each scrub position.
2. A paused locate now only records the position. The paused audio session moves when Play needs it, or when a live note sounds on it. Before, every paused scrub position compiled the audio schedule.

Eager reads left in place:

- `transportProps` reads no playhead or automation value. `playhead-churn.browser.test.ts` counted no rebuild during playback.
- The `viewport` spread in `Timeline.tsx` depends on scroll and zoom, not on the playhead (from reading the code, not measured).
- The per-lane `automation` object in `timeline-workspace.tsx` reads no playhead or evaluated value.

## Proven (no browser needed)

- Lint: 0 warnings, 0 errors. Typecheck: no new errors (96 known).
- `bun run test` with browser tests excluded: `src/hooks` 920 pass, 2 skip; `src/lib` 3068 pass, 1 skip; `src/components` 217 pass, 3 skip; 0 fail in all three.
- The new paused-locate and live-note tests failed on the old code first.
- Playback models (`origin/tear-models`, seed 1, scratch copy): playback 600/600 and edits 300/300 pass, on this branch and on the base. Both skip known bugs. Counts differ slightly in the playback model (`edit-drops-pending-play` 25 here, 24 on base; `loaded-page-evicted` 5 and 6); not analysed.

## Browser results

- With the lid open: `playhead-churn.browser.test.ts` passed. An earlier version of `automation-follow.browser.test.ts` passed all 29 claims (paused scrub, seek, Play from a scrubbed position, scrub while playing, loop, meters; master and track fader, compressor, synth, sampler). That version assumed 150 px/s while the page draws 100 px/s, so its labelled times were 1.5 times too small.
- The committed `automation-follow.browser.test.ts` **has not passed in a valid run**.

## Unexplained: Play after a scrub in the committed browser test

Play did not advance and the console showed `[portable-playback] start failed ... Portable playback control request timed out` (3 of 3 runs). The Mac was in a dark wake with the lid closed, where audio may not run, so this is evidence about neither the base nor the branch. Run the test with the lid open first. If it still fails, run it on fc8302aa5.

## Not done

- Valid browser proof and screenshots.
- All before/after measurements (scrub, first audio after Play, idle CPU, memory, zoom, scroll, drag), at any project size. There are no numbers, so no claim that this is faster.
- Desktop native playback: `setPlayhead` still seeks the native session at each locate. Unchanged and not examined.

## Known trade-off to measure

Play after a paused scrub now does the locate that the scrub used to do, so first audio after Play may be later than before.
