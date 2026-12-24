# Step 1: scrubbing costs what is visible

Status: **not ready to merge**. At 6 tracks, first audio and first playhead movement after a paused scrub are **worse** than on the base (below). Measured at 6 tracks only; memory, idle CPU, 30 and 57 tracks are not measured.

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

The suite counts below are from before the last three fixes.

- Lint: 0 warnings, 0 errors. Typecheck: no new errors (96 known).
- `bun run test` with browser tests excluded: `src/hooks` 920 pass, 2 skip; `src/lib` 3068 pass, 1 skip; `src/components` 217 pass, 3 skip; 0 fail in all three.
- The new paused-locate and live-note tests failed on the old code first.
- Playback models (`origin/tear-models`, seed 1, scratch copy): playback 600/600 and edits 300/300 pass, on this branch and on the base. Both skip known bugs. Counts differ slightly in the playback model (`edit-drops-pending-play` 25 here, 24 on base; `loaded-page-evicted` 5 and 6); not analysed.

## Browser results

With the lid open and no sleep, on the branch head:

- `automation-follow.browser.test.ts` passed all 28 claims (paused scrub, seek, Play from a scrubbed position, scrub while playing, loop, meters; master and track fader, compressor, synth, sampler). `playhead-churn.browser.test.ts` passed.
- An earlier `Portable playback control request timed out` failure happened only with the lid closed and did not recur.
- Screenshots: `~/perf-interactions-results/step1/scrub/automation-follow/` (`paused-scrub-3s` and `playing-after-scrub` for each of the five targets). There is no looping screenshot; loop behaviour is covered by the recorded samples only.
- Ruler bar numbers are blank in these fixture screenshots. `TimelineRuler.tsx` is unchanged from the base; not checked on the base.

## Measurements: 6 tracks

fc8302aa5 against 53141816d, production builds, `ladder-006`, M-series Mac, 120 Hz (frame budget 8.33 ms), 3 runs per side, alternating. Median (min-max). The verdict is the harness's noise rule (`interactions/stats.ts`). No other project size has numbers. No clips were dragged.

### Worse

| First Play after a paused scrub | Base | Branch |
| --- | --- | --- |
| First audio, ms | 68.1 (62.8-72.4) | **89.6 (87.7-92.6)** |
| First playhead movement, ms | 79.8 (73.3-86.4) | **106.4 (102.3-116.2)** |

The ranges do not overlap. This is the expected direction of the change (Play now does the locate the scrub used to do), but it was not profiled, so the cause is not confirmed. How it grows with project size is not measured.

### Frame times

| Interaction | p50 ms base / branch | p95 ms base / branch | Worst ms base / branch | Over 8.3 ms base / branch | Over 12.5 ms base / branch |
| --- | --- | --- | --- | --- | --- |
| Paused scrub | 8.3 / 8.3 | 10.0 (9.8-10.1) / 10.0 (9.7-10.1) | 18.5 (10.4-25.1) / 10.4 (10.4-10.4) | 0.539 / 0.519 | 0.008 / 0.000 |
| Scrub while playing | 8.3 / 8.3 | 10.1 (9.9-10.1) / 10.0 (9.9-10.2) | 18.0 (10.4-18.2) / 10.4 (10.4-10.4) | 0.505 / 0.525 | 0.005 / 0.000 |
| Zoom, paused | 8.3 / 8.3 | 10.0 / 9.9 | 16.8 (10.4-17.8) / 10.4 (10.4-17.3) | 0.505 / 0.514 | 0.001 / 0.000 |
| Zoom, playing | 8.3 / 8.3 | 10.0 / 10.0 | 17.3 (15.9-24.9) / 16.7 (10.4-16.8) | 0.515 / 0.534 | 0.001 / 0.001 |
| Horizontal scroll, paused | 8.4 / 8.4 | 16.8 / 16.8 | 18.5 / 18.5 | 0.602 / 0.596 | 0.164 / 0.136 |
| Horizontal scroll, playing | 8.9 / 8.4 | 17.3 / 16.9 | 18.4 / 18.4 | 0.664 / 0.603 | 0.320 / 0.182 (better) |
| Vertical scroll, paused | 8.3 / 8.3 | 10.0 / 9.8 | 10.4 (10.4-17.5) / 10.4 (10.4-16.5) | 0.495 / 0.527 | 0.000 / 0.000 |
| Vertical scroll, playing | 8.3 / 8.3 | 10.1 / 9.9 | 17.4 (17.3-17.7) / 10.4 (better) | 0.523 / 0.512 | 0.020 / 0.000 |
| Playback | 8.3 / 8.3 | 9.9 / 9.9 | 16.4 / 17.1 | 0.514 / 0.515 | 0.001 / 0.001 |

- Every difference not marked "better" is within noise.
- **No paused scrub speedup is shown at 6 tracks.** The base was already at the display rate there.
- "Over 8.3 ms" reads about 0.5 even on a smooth run, because a 120 Hz frame interval scatters around 8.33 ms. Use "over 12.5 ms" to judge missed frames.
- Long-animation-frame script sum: 0 ms in every run on both sides (only frames over 50 ms are recorded).
- The two "better" rows have no known cause.

### Other Play timings

| Metric, ms | Base | Branch |
| --- | --- | --- |
| First Play of the prepared session, first audio | 62.4 (56.9-63.5) | 66.7 (64.1-71.0) |
| Play press, first audio | 64.7 (63.1-67.7) | 70.6 (61.5-89.9) |
| Play press, first playhead movement | 84.3 (69.6-85.6) | 80.8 (80.1-104.7) |

All within noise. The harness waits for the app's ready-to-play mark (about 0.6 s here) before any interaction, so "first Play" is not a Play pressed during preparation.

### Not measured at 6 tracks

Memory and idle CPU. One base run finished before the Mac slept with its lid closed; the branch run was rejected. One run of one side is not a comparison.

## Seen at 57 tracks (single exploratory runs, not results)

`boundary-fit-057`: 63 rows, 206 devices, 43 lanes, 9689 points.

- Play pressed right after opening took about 95 s to start, on the base and on the branch. That the time is preparation and Stretch rendering is an inference.
- A second clip drag made immediately after the first was ignored, on the base and on the branch.

## Not done

- Memory and idle CPU at any size.
- Every metric at 30 and 57 tracks, including the paused scrub this change is meant to speed up.
- The drag regression check at 6 tracks: not measured.
- A CPU profile of the paused scrub at 57 tracks. The per-move analysis above is still from reading the code.
- A full rerun of the `src/hooks`, `src/lib` and `src/components` suites since the last three fixes. The two affected test files pass (519 pass, 1 skip).
- Desktop native playback: `setPlayhead` still seeks the native session at each locate. Unchanged and not examined.

Raw data, logs, the harness patch and the run scripts: `~/perf-interactions-results/step1/scrub/`.
