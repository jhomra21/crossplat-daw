# Step 1: scrubbing costs what is visible

Status: **not ready to merge**. Implemented and non-browser checks pass (see below); **not measured**, browser proof incomplete. Do not merge until the items under "Not done" are done.

## What changed

1. The device panels, the master sidebar row, the track sidebar and the timeline overlays now receive one object each with a getter per changing field. Before, reading any field rebuilt the whole object and subscribed the reader to every field, including the evaluated automation values that change at each scrub position.
2. A paused locate now only records the position. The paused audio session moves when Play needs it, or when a live note sounds on it. Before, every paused scrub position compiled the audio schedule.

Eager reads left in place:

- `transportProps` reads no playhead or automation value. `playhead-churn.browser.test.ts` counted no rebuild during playback.
- The `viewport` spread in `Timeline.tsx` depends on scroll and zoom, not on the playhead (from reading the code, not measured).
- The per-lane `automation` object in `timeline-workspace.tsx` reads no playhead or evaluated value.

## Behaviour changes

- **A held note now sounds on while you scrub paused.** Before, each paused locate changed the transport epoch, which released every instrument voice, so scrubbing cut a held note. Decided: a note the user still holds keeps sounding until released, so no reset was added. It sounds with the automation of the position where it started. Nothing in `docs/ableton-ui-reference/` or the other docs states what Ableton does here.
- The held note still ends when the session has to move: a second note pressed after the scrub (or the next arpeggiator step) moves it to the new position, and so does Play from another position. The released note gets no later note-off. The user's key is still down at that point, so this is a limit of "keeps sounding until released".
- A held arpeggiator moves the session on the first step after the playhead changes, so during a long scrub it compiles at up to the step rate, not once per pointer move.
- A live note waits until the session stands at its own playhead, also behind a preparation for another position. If the kept session refuses the locate, a fresh one is prepared there. If that fails too, the note is dropped and the preparation reports why (once per distinct message).

## Per pointer move: project-wide automation (analysis only, not changed, not measured)

The schedule compile is gone, but a paused locate still does work for every automation envelope in the project, visible or not. E is the number of envelopes, P the points in one envelope.

| What runs | Where | Cost per move |
| --- | --- | --- |
| Cancel scheduled values for every envelope | `useTimelinePlayback.ts` `setPlayhead` → `AudioEngine.cancelAutomationSchedules` | E binding lookups |
| Apply every enabled envelope at the playhead | `AudioEngine.applyAutomationAtTimelineSec` → `applyAutomationEnvelopeAtTime` (`automation.ts`) | E binding lookups, plus a normalize (copy and sort) of each envelope's points, O(P log P) |
| Evaluate every enabled, not overridden envelope for the UI | `evaluatedValuesByTargetKey` memo (`useTimelineAutomationController.ts`) → `evaluatedAutomationValuesByTargetKey` | A second normalize of each envelope's points, O(P log P) |
| Compare the new value map with the old one and notify readers | same memo (`sameData`), `mappedValuesShown`; sidebar rows, master row, effects panel | O(E), plus the visible readers when any one value changed |

So it grows as about 2 × E × P log P. Tracks matter through the envelopes they carry (and the visible rows that read values). An envelope with no audio binding, such as a synth parameter, is normalized too. The evaluation memo also runs on each playhead publication during playback. The cost of a binding lookup depends on the track's effect chain and is small next to the sort only if P is large; this is from reading the code.

Smallest root-cause fix to propose: stop normalizing on every evaluation (`automation-parameters.ts` in `evaluatedAutomationValuesByTargetKey`, and `automation.ts` in `applyAutomationEnvelopeAtTime`). `valueAtAutomationTime` already states that points are normalized where they are persisted and edited. That leaves O(E log P) with no allocation per point. Before doing it, check that every way envelopes reach the client (local load, Convex rows, import) yields normalized points; if one does not, normalize once there. Skipping envelopes that are not visible would be a bigger change, because the engine also needs the hidden ones, so decide that after measuring.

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
