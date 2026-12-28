# Step 1: scrubbing costs what is visible

Status: **not ready to merge**.

- At 30 tracks Play right after a paused scrub is **not instant** on either side (about 1.4 s on the branch, 1.6 s on the base).
- At 30 tracks playback stops by itself at 15.8 s, on the base too (below).
- Fixed since the last measurements: the worse worst frame of `scrub-playing` at 30 tracks (cause below).
- At 6 tracks Play after a paused scrub is no slower than on the base.
- Not measured: memory, idle CPU, 57 tracks, the CPU profile of the paused scrub.

## What changed

1. The device panels, the master sidebar row, the track sidebar and the timeline overlays now receive one object each with a getter per changing field. Before, reading any field rebuilt the whole object and subscribed the reader to every field, including the evaluated automation values that change at each scrub position.
2. The paused audio session follows the playhead once per finished gesture, not once per pointer move. Before, every paused scrub position compiled the audio schedule.
   - A discrete locate (ruler click, keyboard, locator, Stop, a programmatic locate) moves it at once (`setPlayhead` in `useTimelinePlayback.ts`).
   - A scrub drag moves nothing until release or `pointercancel` (`beginScrub` / `endScrub`, called by `usePlayheadControls.ts`). A click is a press plus a release, so it moves the session once.
   - `ensureLivePortableSession` is the one owner. It waits out a preparation in flight and then reads the playhead, so any number of locates made meanwhile cost one more move, to the last.
   - `ensurePrepared` still seeks a kept paused session in place; the session is not rebuilt (the tests count one session).
   - Play pressed during a drag locates for itself. Play pressed during a preparation waits for that one preparation, then moves to the last position; it does not wait for queued older positions. An in-flight seek is not aborted.
   - While playing, only the newest of a burst of locates follows edits when it settles (d273d8c7a).
- Desktop native playback is unchanged.

Eager reads left in place:

- `transportProps` reads no playhead or automation value. `playhead-churn.browser.test.ts` counted no rebuild during playback.
- The `viewport` spread in `Timeline.tsx` depends on scroll and zoom, not on the playhead (from reading the code, not measured).
- The per-lane `automation` object in `timeline-workspace.tsx` reads no playhead or evaluated value.

## Behaviour changes

- **A held note keeps sounding while you drag a paused scrub**, with the automation of the position where it started. On the base, the first paused locate of a drag cut it. Nothing in `docs/ableton-ui-reference/` or the other docs states what Ableton does here.
- **Releasing the scrub at another position ends the held note**, as pressing a second note or a discrete locate does, because the session moves. The released note gets no later note-off, although the user's key is still down. Releasing where the session already stands does not end it.
- A way to keep it: skip the follow while the controller holds live notes and run it when the last one is released. That needs the live module to tell the hook about releases, and an arpeggiator releases a note at each step, so it is not a few lines. Not built.
- A held arpeggiator moves the session on the first step after the playhead changes, so during a long scrub it compiles at up to the step rate, not once per pointer move.
- A live note waits until the session stands at its own playhead, also behind a preparation for another position. If the kept session refuses the locate, a fresh one is prepared there. If that fails too, the note is dropped and the preparation reports why (once per distinct message).

## Per pointer move: project-wide automation (not changed)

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

- The gesture tests in `useTimelinePlayback.test.ts` count session seeks and compiles per gesture and check the position for Play during a drag, during the release's move, after it, and during an earlier move. Nine tests failed before the follow rule.
- `useTimelinePlayback.test.ts` and `portable-browser-playback-controller.test.ts`: 525 pass, 1 fail (`STEP7B3 real host paused edit during claimed latency`, which also fails on fc8302aa5).
- Playback models (`origin/tear-models`, seed 1, scratch copy): playback 600/600 and edits 300/300 passed on 53141816d and on the base, before the follow rule. Not rerun since.

## Browser results

With the lid open and no sleep, on 00518f884 (both tests rerun there):

- `automation-follow.browser.test.ts` passed all 28 claims (paused scrub, seek, Play from a scrubbed position, scrub while playing, loop, meters; master and track fader, compressor, synth, sampler). `playhead-churn.browser.test.ts` passed.
- An earlier `Portable playback control request timed out` failure happened only with the lid closed and did not recur.
- Screenshots: `~/perf-interactions-results/step1/scrub/automation-follow/` (`paused-scrub-3s` and `playing-after-scrub` for each of the five targets). There is no looping screenshot; loop behaviour is covered by the recorded samples only.
- Ruler bar numbers are blank in these fixture screenshots. `TimelineRuler.tsx` is unchanged from the base; not checked on the base.

## Measurements: 6 tracks

fc8302aa5 against 00518f884, production builds, `ladder-006`, M-series Mac, 120 Hz (frame budget 8.33 ms), 3 runs per side, alternating, lid open, AC power, no sleep, other processes under the harness's load limit. Median (min-max). No clips were dragged.

| ms | Base | Branch | Verdict |
| --- | --- | --- | --- |
| Cold Play, first audio | 61.8 (61.1-65.6) | 61.1 (60.4-62.5) | within noise |
| Cold Play, first playhead movement | 44.5 (40.6-45.6) | 44.7 (44.2-46.8) | within noise |
| Play press, first audio | 66.8 (62.8-72.2) | 63.0 (62.7-63.2) | within noise |
| Play press, first playhead movement | 82.8 (81.3-84.5) | 78.3 (76.1-83.9) | within noise |
| Play at once after a paused scrub, first audio | 65.1 (63.1-65.5) | 56.8 (56.0-68.3) | within noise |
| Play at once after a paused scrub, first playhead movement | 82.0 (80.1-85.5) | 77.4 (72.3-80.2) | within noise |
| Play about 1 s after a paused scrub, first audio | 65.5 (62.3-77.5) | 63.5 (59.9-68.9) | within noise |
| Play about 1 s after a paused scrub, first playhead movement | 80.0 (79.6-82.6) | 72.2 (71.7-84.8) | within noise |
| Paused scrub, frame p50 | 8.3 (8.3-8.3) | 8.3 (8.3-8.3) | within noise |
| Paused scrub, frame p95 | 9.8 (9.8-9.9) | 10.0 (9.9-10.1) | within noise |
| Paused scrub, worst frame | 10.4 (10.3-10.5) | 10.4 (10.3-10.4) | within noise |

"At once" means the harness clicks Play as soon as it can after the release (a few tens of milliseconds). Before the follow rule (53141816d) the first Play after a paused scrub was 89.6 ms (87.7-92.6) to first audio against 68.1 (62.8-72.4) on the base; those runs are not comparable one to one with these.

### Other frame times (53141816d, before the follow rule, not remeasured)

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

## Measurements: 30 tracks

fc8302aa5 against d273d8c7a, production builds, `ladder-030`, same machine and conditions as at 6 tracks, 3 valid runs per side, alternating, no clip drags. Median (min-max), judged by the harness's noise rule. The harness waits for the app's ready-to-play mark (about 36-38 s on both sides), which comes after the Stretch renders. Its sound check was skipped (`PERF_SKIP_SOUND=1`): it failed on both sides with no signal on 61 track readings around 232 s, not examined. Raw data: `scrub-v2/ladder-030/`.

Nothing is worse than the base beyond noise. `playback-plain` has no comparison, because it failed in every branch run (see the stop section below).

### Play

| ms | Base | Branch | Verdict |
| --- | --- | --- | --- |
| Cold Play, first audio | 136.6 (135.8-153.8) | 139.1 (131.2-141.7) | within noise |
| Cold Play, first playhead movement | 85.1 (77.0-91.9) | 72.2 (64.5-74.3) | within noise |
| Cold Play, worst frame | 32.7 (25.1-33.3) | 17.5 (16.5-25.0) | better |
| Play press, first audio | 139.2 (137.7-145.1) | 139.1 (129.2-139.3) | within noise |
| Play press, first playhead movement | 146.6 (140.8-150.3) | 99.9 (71.0-111.3) | within noise |
| Play press, worst frame | 21.9 (13.2-25.0) | 23.9 (17.7-24.9) | within noise |
| Play at once after a paused scrub, first audio | 1643.8 (1591.4-1908.4) | 1394.0 (1388.9-1404.0) | within noise |
| Play at once after a paused scrub, first playhead movement | 1645.6 (1593.1-1910.5) | 1401.9 (1393.0-1410.8) | within noise |
| Play at once after a paused scrub, worst frame | 37.5 (37.3-42.0) | 10.4 (10.3-10.4) | better |
| Play about 1 s after a paused scrub, first audio | 795.1 (716.8-909.9) | 394.2 (384.9-456.5) | better |
| Play about 1 s after a paused scrub, first playhead movement | 796.9 (719.6-911.5) | 402.1 (388.7-463.4) | better |
| Play about 1 s after a paused scrub, worst frame | 29.7 (25.1-30.0) | 13.4 (10.3-13.5) | better |

Play after a paused scrub is far slower than a normal press on both sides, also 1 s later. That the one preparation at release is what Play waits for is an inference; not profiled.

### Frame times

"Over budget" is the share of frames over the harness's budget. LoAF script is the summed script time of long animation frames (over 50 ms).

| Interaction, ms unless a share | Base | Branch | Verdict |
| --- | --- | --- | --- |
| Paused scrub p50 | 16.3 (10.2-16.6) | 8.3 (8.3-8.3) | within noise |
| Paused scrub p95 | 50.0 (49.9-50.4) | 9.8 (9.7-10.0) | better |
| Paused scrub worst | 116.7 (83.2-118.2) | 33.4 (33.4-34.5) | better |
| Paused scrub over budget | 0.550 (0.497-0.558) | 0.003 (0.003-0.005) | better |
| Paused scrub LoAF script | 381.1 (339.1-450.2) | 0.0 (0.0-0.0) | better |
| Scrub while playing p50 | 16.5 (8.5-16.6) | 8.3 (8.3-8.3) | within noise |
| Scrub while playing p95 | 49.9 (49.8-50.2) | 9.7 (9.4-10.0) | better |
| Scrub while playing worst | 108.6 (99.9-116.6) | 34.4 (34.2-41.6) | better |
| Scrub while playing over budget | 0.562 (0.418-0.566) | 0.008 (0.006-0.009) | better |
| Scrub while playing LoAF script | 386.0 (372.7-414.3) | 0.0 (0.0-0.0) | better |
| Zoom paused p95 | 9.8 (9.6-9.8) | 9.9 (9.9-10.1) | within noise |
| Zoom paused worst | 49.8 (41.7-50.1) | 18.3 (16.8-25.7) | better |
| Zoom playing p95 | 10.2 (10.2-15.5) | 10.0 (9.8-10.1) | within noise |
| Zoom playing worst | 26.3 (24.9-1633.4) | 25.1 (24.7-41.7) | within noise |
| Zoom playing LoAF script | 1660.9 (1643.2-1662.0) | 0.0 (0.0-23.9) | better |
| Horizontal scroll paused p95 | 17.2 (17.0-17.7) | 17.1 (17.0-17.4) | within noise |
| Horizontal scroll paused worst | 25.2 (25.1-25.3) | 18.4 (18.2-25.0) | within noise |
| Horizontal scroll playing p95 | 18.3 (18.3-24.9) | 17.3 (17.2-17.4) | within noise |
| Horizontal scroll playing worst | 133.3 (117.0-133.9) | 125.0 (108.3-125.0) | within noise |
| Vertical scroll paused p95 | 9.8 (9.4-9.9) | 10.0 (9.4-10.1) | within noise |
| Vertical scroll paused worst | 16.9 (10.3-16.9) | 10.4 (10.4-17.0) | within noise |
| Vertical scroll playing p95 | 16.6 (16.5-16.6) | 10.0 (9.9-10.3) | better |
| Vertical scroll playing over budget | 0.069 (0.065-0.070) | 0.007 (0.004-0.019) | better |
| Vertical scroll playing worst | 17.7 (17.7-109.3) | 16.7 (16.7-100.6) | within noise |

## The one long task while playing: cause

Before d273d8c7a `scrub-playing` had a worst frame of 1600.0 ms (1234.2-1641.6) on the branch (00518f884, `scrub-v2/ladder-030-00518f884/`) against 116.6 (108.3-116.7) on the base.

CPU profiles at 30 tracks (`scrub-v2/profile-030/`) show one task inside `followPortableEdits`: about 1.6 s, on the base in `zoom-playing` and on the branch in `scrub-playing`. Nearly all of it is in `readDesiredScheduleFingerprint` and `readNativePreviewTrackFingerprint` (`playback-session-reconciliation.ts`), which serialize every track and clip with `JSON.stringify`. Every locate while playing called the follow when it settled, so locates queued behind a slow one each paid for it in the same task.

d273d8c7a lets only the newest locate follow. The profiles of that build show no `followPortableEdits` stretch, and the table above shows no long task in `scrub-playing` or `zoom-playing`. The fingerprint itself is unchanged, so each follow still serializes the whole project once.

## Found on the base too: playback stops at 15.8 s at 30 tracks

The app logs `[portable-playback] schedule refresh failed Portable playback sources-replaced was rejected.` and stops, with the playhead at 15.78 s. Seen on the base, on 53141816d and on the branch. Running only `playback-plain` it failed in all 3 passes of all 3 runs on both sides. In the full runs it failed in 2 of 3 branch runs and in no base run, because the playhead stood elsewhere. Not examined or fixed here. Logs: `scrub-v2/diag-stall/` and `scrub-v2/ladder-030-plain/`.

## Seen at 57 tracks (single exploratory runs, not results)

`boundary-fit-057`: 63 rows, 206 devices, 43 lanes, 9689 points.

- Play pressed right after opening took about 95 s to start, on the base and on the branch. That the time is preparation and Stretch rendering is an inference.
- A second clip drag made immediately after the first was ignored, on the base and on the branch.

## Not done

- Memory and idle CPU at any size.
- 57 tracks: paused scrub, zoom and scroll.
- The CPU profile of the paused scrub at 57 tracks and the share of the automation walk. The per-move analysis above is still from reading the code. The profiling builds waited two hours for the shared heavy-job lock and never started.
- The drag regression check: not measured (no clip drags, as asked).
- Windows: nothing measured.
- Desktop native playback: unchanged and not examined.

Raw data, logs, the harness patch and the run scripts: `~/perf-interactions-results/step1/scrub-v2/` (since the follow rule) and `.../scrub/` (before).
