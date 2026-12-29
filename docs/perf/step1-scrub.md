# Step 1: scrubbing costs what is visible

Status: measured on the final app code (d273d8c7a). No measured number is worse than the base beyond noise. Open:

- Scrubbing while playing at 30 tracks is slow again (p95 33-41 ms) when this branch is combined with the audio fixes, unless `fix-edit-while-playing` (8d36733a6) is in too. See "Combined with the audio fixes".
- Playback stops by itself on the 30-track project, on the base too (below). `playback-plain` therefore has no comparison.
- At 30 tracks Play right after a paused scrub is **not instant** on either side (about 1.4 s on the branch, 1.6 s on the base).
- At 30 tracks the branch logs a seek retry while scrubbing during playback that the base does not (it succeeds; not examined).
- At 30 tracks "idle" CPU reads about 64% of a core on both sides; not examined.
- Play timings at 6 tracks were measured on 00518f884, before d273d8c7a, and not repeated.
- Not measured: 57 tracks (single exploratory runs only), a CPU profile of the paused scrub, CPU and memory while playing at 30 tracks, clip drags, Windows.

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

## Known limits

Found by reading the code in review, not reproduced. The first two need a preparation that is still running, which in practice is the first gesture on a large project.

- While paused, a live note played in the middle of a drag can put the paused audio session back at the note's position after the drag has ended elsewhere. The playhead on screen is right. The next locate, note or Play corrects it, because each carries its own position. The base did not move a prepared session for a note.
- An edit that arrives during a second drag, before the first preparation has installed its session, is not adopted by the paused session until the next edit or Play. Nothing is lost: Play takes what the session compiled as its baseline and then adopts the edit.
- Home or End pressed while the pointer still holds the playhead moves the paused audio session only when the pointer is released.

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

## Tests and checks

On 99b2af83d (the merge of master into the branch; `src`, `packages` and `apps` are the same as d273d8c7a):

- `src/hooks`: 928 pass, 2 skip, 0 fail. `src/components`: 217 pass, 3 skip, 0 fail. `src/lib` (four processes): 3076 pass, 1 skip, 0 fail. Browser tests excluded.
- `bun run lint`: 0 warnings, 0 errors. `bun run typecheck`: no new errors (96 known).
- `automation-follow.browser.test.ts` and `playhead-churn.browser.test.ts`: 2 pass, 0 fail, lid open. The first covers paused scrub, seek, Play from a scrubbed position, scrub while playing, loop and meters for master and track fader, compressor, synth and sampler.

After merging master again (175525e0c, with PR 422 and the undo fixes of PR 423): `bun run lint` 0 warnings, 0 errors; `bun run typecheck` no new errors (96 known); `bun run ci wasm test` passed (6923 pass, 6 skip, 0 fail). PR 423 changes app code, including `Timeline.tsx` (merged without conflicts). The browser tests and the measurements were not rerun on this merge.

The gesture tests in `useTimelinePlayback.test.ts` count session seeks and compiles per gesture; nine of them failed before the follow rule. The playback models (`origin/tear-models`, seed 1) passed on 53141816d and were not rerun after the follow rule.

Screenshots from 00518f884: `~/perf-interactions-results/step1/scrub/automation-follow/`. There is no looping screenshot. Ruler bar numbers are blank in them; `TimelineRuler.tsx` is unchanged from the base, and this was not checked on the base.

## Measurements: 6 tracks, scrub frames

fc8302aa5 against d273d8c7a, `ladder-006`, 3 runs per side, alternating, lid open, AC power, no sleep, 120 Hz. Median (min-max). Raw data: `scrub-v2/final/ladder-006/`.

| Scrub | Base | Branch | Verdict |
| --- | --- | --- | --- |
| Paused p50, ms | 8.3 (8.3-8.3) | 8.3 (8.3-8.3) | within noise |
| Paused p95, ms | 10.0 (9.1-10.1) | 10.0 (9.8-10.1) | within noise |
| Paused worst, ms | 10.4 (10.4-16.6) | 10.4 (10.4-10.4) | within noise |
| Paused share over 8.3 ms | 0.615 (0.584-0.677) | 0.542 (0.538-0.600) | within noise |
| Playing p50, ms | 8.3 (8.3-8.3) | 8.3 (8.3-8.3) | within noise |
| Playing p95, ms | 9.7 (9.1-9.9) | 9.7 (9.7-10.0) | within noise |
| Playing worst, ms | 10.4 (9.4-10.5) | 10.4 (10.4-10.4) | within noise |
| Playing share over 8.3 ms | 0.631 (0.564-0.676) | 0.592 (0.577-0.615) | within noise |

The share over 8.3 ms reads about 0.5-0.6 on a smooth run, because a 120 Hz frame interval scatters around 8.33 ms.

## Measurements: 6 tracks, Play and other interactions (older builds)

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

Nothing is worse than the base beyond noise. `playback-plain` has no comparison, because it failed in the branch runs of these pairs (see the stop section below).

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
| Paused scrub share over 8.3 ms | 0.817 (0.781-0.819) | 0.607 (0.545-0.641) | within noise |
| Paused scrub LoAF script | 381.1 (339.1-450.2) | 0.0 (0.0-0.0) | better |
| Scrub while playing p50 | 16.5 (8.5-16.6) | 8.3 (8.3-8.3) | within noise |
| Scrub while playing p95 | 49.9 (49.8-50.2) | 9.7 (9.4-10.0) | better |
| Scrub while playing worst | 108.6 (99.9-116.6) | 34.4 (34.2-41.6) | better |
| Scrub while playing over budget | 0.562 (0.418-0.566) | 0.008 (0.006-0.009) | better |
| Scrub while playing share over 8.3 ms | 0.775 (0.736-0.797) | 0.552 (0.519-0.556) | within noise |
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

## Memory and idle CPU: 30 tracks

fc8302aa5 against d273d8c7a, 3 runs per side, alternating, same conditions. Play was off (`--no-play`), because playback stops by itself on this project; "after repeated use" is two more passes of paused scrub, zoom and scroll. Raw data: `scrub-v2/final/ladder-030/`.

| Metric | Base | Branch | Verdict |
| --- | --- | --- | --- |
| Memory idle, MB | 838.0 (837.4-842.0) | 830.0 (827.1-830.0) | within noise |
| Memory after repeated use, MB | 1098.4 (1095.0-1100.0) | 909.0 (907.1-929.0) | better |
| Heap idle, MB | 80.0 (80.0-80.0) | 76.1 (76.1-76.1) | within noise |
| Heap after repeated use, MB | 83.8 (83.8-83.9) | 78.6 (78.6-78.7) | within noise |
| "Idle" CPU, % of a core | 64.4 (64.3-64.6) | 64.9 (64.5-65.1) | within noise |

Three more full runs per side, on the regenerated project with transport positions logged between interactions (`scrub-v2/plain-start/`), give the same scrub picture. Over all 6 runs per side, median (min-max):

| Scrub | Base | Branch |
| --- | --- | --- |
| Paused p95, ms | 50.1 (48.6-65.0) | 9.8 (9.7-10.1) |
| Paused worst, ms | 116.7 (83.2-118.2) | 34.1 (33.4-41.7) |
| Paused share over 8.3 ms | 0.831 (0.781-0.900) | 0.588 (0.545-0.641) |
| Playing p95, ms | 46.1 (26.5-50.2) | 9.7 (9.4-10.0) |
| Playing worst, ms | 104.3 (59.7-116.6) | 40.9 (34.2-41.7) |
| Playing share over 8.3 ms | 0.798 (0.736-0.852) | 0.533 (0.515-0.556) |

In the position-logged runs the branch logged `seek failed; resubmit 1 of 8 at a later block boundary` during scrub while playing in 4 of 6 passes, and the base in none of 6. The retry succeeded and playback continued. Why is not examined.

## The one long task while playing: cause

Before d273d8c7a `scrub-playing` had a worst frame of 1600.0 ms (1234.2-1641.6) on the branch (00518f884, `scrub-v2/ladder-030-00518f884/`) against 116.6 (108.3-116.7) on the base.

CPU profiles at 30 tracks (`scrub-v2/profile-030/`) show one task inside `followPortableEdits`: about 1.6 s, on the base in `zoom-playing` and on the branch in `scrub-playing`. Nearly all of it is in `readDesiredScheduleFingerprint` and `readNativePreviewTrackFingerprint` (`playback-session-reconciliation.ts`), which serialize every track and clip with `JSON.stringify`. Every locate while playing called the follow when it settled, so locates queued behind a slow one each paid for it in the same task.

d273d8c7a lets only the newest locate follow. The profiles of that build show no `followPortableEdits` stretch, and the table above shows no long task in `scrub-playing` or `zoom-playing`. The fingerprint itself is unchanged, so each follow still serializes the whole project once.

## Combined with the audio fixes: 30 tracks

This branch alone scrubs smoothly while playing partly because the slow audio engine answers few seeks. Combined with `fix-playback-refresh-stop` (f382c39cd) and `perf-leak-and-effects` (2615e8a5c), the audio thread keeps up, every seek completes, and the next one starts at once.

Seek counters in readable builds, one run per build, three passes each, the whole `scrub-playing` interaction:

| Build | Seeks started per pass | Time per seek, ms | Compile per seek, ms | p95 / worst frame, ms |
| --- | --- | --- | --- | --- |
| This branch alone | 2 | about 1450 | 60-62 | 10.2 / 43.6 |
| All three | 25-27 | 88-102 | 61-62 | 40.0 / 43.0 |
| All three, plus only the early return of 8d36733a6 | 51-57 | 38-44 | 17-18 | 10.2 / 10.4 |
| This branch, `perf-leak-and-effects` and `fix-edit-while-playing` (c33abdca4) | 53-58 | 38-43 | 17 | 10.2 / 10.4 |

- **Cause.** `seekAttempt` compiles the schedule window about seven times: it halves the window from 30 s to 3.75 s until it fits, compiles that size again, and once more for the page fit. In the CPU profile of the three branches, the 40-49 busy stretches over 14 ms per pass average 40-44 ms, of which `seekAttempt` is 33-35 and `normalizeLegacyMidiClip` 20-23. `compileClipInstrumentExpression` parsed the notes of every MIDI clip in the project, also of clips outside the window.
- **Fix.** 8d36733a6 on `fix-edit-while-playing` returns before parsing a clip that has nothing in the window. The third row shows that this change alone is enough. No app code changed on this branch for it.
- **Merge order.** `perf-leak-and-effects` and this branch need that change to land with them or before them. Merging c33abdca4 or 0445f737f into this branch conflicts in one line, the `return` of `portable-playback-session.ts`: keep both `releaseSession` and `compileContinuation`.
- **Sound during a drag.** While the pointer keeps moving, each seek is replaced before it may run the transport, so the transport stays stopped until the pointer rests or is released. In every pass of the last three rows only the last seek ran it. This rule is in `portable-playback-seek.ts`, which this branch does not change. It was read from the counters, not listened to.
- Left as it is: the repeated compile of the size that fits. With 8d36733a6 each compile takes about 2.4 ms.

Production builds, `ladder-030`, two passes per run, lid open, AC power, 120 Hz. "Before" is the three branches, 4 runs, median (min-max). "After" is this branch, `perf-leak-and-effects` and c33abdca4, **one run**, so differences other than `scrub-playing` are not established.

| ms unless a share | Before | After |
| --- | --- | --- |
| Scrub while playing p95 | 33.5 (33.4-41.3) | 9.4 |
| Scrub while playing worst | 42.7 (42.3-43.5) | 10.3 |
| Scrub while playing over budget | 0.166 (0.149-0.192) | 0.000 |
| Paused scrub p95 | 9.9 (9.3-10.2) | 10.0 |
| Paused scrub worst | 33.8 (33.4-35.0) | 10.4 |
| Zoom playing p95 | 9.6 (9.0-9.7) | 10.0 |
| Zoom playing worst | 121.0 (116.7-125.1) | 75.0 |
| Zoom playing over budget | 0.011 (0.010-0.017) | 0.024 |
| Playback p95 | 8.7 (8.5-9.2) | 9.6 |
| Playback worst | 100.8 (100.1-108.4) | 58.8 |
| Play at once after a paused scrub, first audio | 82.4 (79.0-85.8) | 81.5 |
| Play about 1 s after a paused scrub, first audio | 81.9 (77.1-86.9) | 80.5 |

Checks on the combined tree of the last row: the five test files of the transport hook, the portable controller, the paged refill and the MIDI expression 583 pass, 1 skip, 0 fail; `bun run lint` 0 warnings, 0 errors; `bun run typecheck` no new errors (96 known). Raw data, profiles and scripts: `~/perf-interactions-results/step1/s1y/`; the first three "before" runs are in `.../combined/`.

## Playback stops by itself at 30 tracks, on the base too

The app logs `[portable-playback] schedule refresh failed` and stops; the base does it too, so the stop exists without this branch (single runs per position): `playback-plain` alone, started near 0.4 s, stopped at 2.28 s (`sources-replaced was rejected`) on each side, two base full runs stopped at 5.65 s (`Portable Stretch source range ... was rejected`), and earlier diagnostic full runs of both sides stopped at 15.78 s. Three later branch full runs did not fail `playback-plain`, but the saved 30-track pairs failed it in 4 of 6 measured branch passes and no base pass, at positions that were not logged, so those failures are not explained. The cause is being handled outside this branch; logs are in `scrub-v2/plain-start/` and `scrub-v2/diag-stall/`.

## Seen at 57 tracks (single exploratory runs, not results)

`boundary-fit-057`: 63 rows, 206 devices, 43 lanes, 9689 points.

- Play pressed right after opening took about 95 s to start, on the base and on the branch. That the time is preparation and Stretch rendering is an inference.
- A second clip drag made immediately after the first was ignored, on the base and on the branch.

## Test projects

macOS cleared the generated stress projects from the temp directory on 2026-12-28. They were generated again (`/tmp/s1k-stress`) with the pitch clamp of 99b9bba17 applied to the harness's generator; the 30-track file's checksum differs from the earlier one. Each comparison used one file for both sides. The 30-track scrub and Play pairs above used the earlier file, the 6-track scrub and 30-track memory runs the new ones.

Raw data, logs, the harness patch and the run scripts: `~/perf-interactions-results/step1/scrub-v2/` (since the follow rule) and `.../scrub/` (before).
