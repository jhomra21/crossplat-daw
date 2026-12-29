# Step 1: closed projects and the unused Web Audio effect set

Date: 2026-12-24. Base: `fc8302aa5`.

**Status: ready, but it merges after `fix-playback-refresh-stop`.** The audio defects found in review are fixed and proven in
recordings (2026-12-28). The 6-track runs and the 30-track memory runs are complete. Without the playback fix, a 30-track
project still stops by itself, and sooner than on the base (see "30 tracks").

## Part 1: closed projects stayed in memory

Causes:

- `useProjectPersistedState` called `onCleanup` inside an effect's apply function, where Solid 2 drops it, so every
  closed editor stayed subscribed to a module-level target. The apply now returns the unsubscribe.
- A disabled solid-query 6 query with nothing cached hands Solid one shared promise that never settles, which keeps
  every disposed reader alive ([TanStack/query#12886](https://github.com/TanStack/query/issues/12886), fix
  [#12887](https://github.com/TanStack/query/pull/12887) unmerged and unreleased on 2026-12-23, so rc.7 has it too).
  `useConvexQuery` now creates the query only while it has arguments or cached data. No dependency patch.
- The default-sample catalog's 24 h cache kept functions declared inside the hook. They moved to module scope.

## Part 2: a second effect set ran beside the portable core

The portable core plays straight to `context.destination`. The Web Audio track graph received no clip audio, yet built
every track effect, a meter worklet per track and the master chain.

| Consumer | Uses the Web Audio graph? | Evidence (code reading) |
| --- | --- | --- |
| Recording monitor, browser default (portable recording off) | Yes: monitored track, its effects and routes, master | `recording-runtime.ts` `connectMonitor` |
| Recording monitor, portable or native | No | `useTrackRecording.ts`, `portable-playback-recording.ts` |
| Metronome | Master input and master chain only | `metronome-runtime.ts` |
| Live MIDI notes, audition, arpeggiator | No: portable or native | `useTimelineMidiOverlay.ts` |
| Sample preview | No: source to `destination` | `browser-sample-preview.ts` |
| Meters and spectrum | No: portable or native | `useTimelinePlayback.ts` |
| Return, group, master tracks | Only as targets of a monitored route | `live-mixer-runtime.ts` |
| Calibration, test tone | No: straight to `destination` | `audio-engine.ts` |
| Effects panel | Pushes chains; now kept until nodes exist | `useEffectsPanelAudioSync.ts` |

Now:

- Track nodes exist only for monitored tracks and what they route into, only while monitoring.
- The master chain exists only while the metronome is on or a track is monitored.
- The Web Audio metering runtime and `track-meter-processor-v2` are deleted (nothing subscribed). The `track-meter`
  fault kind stays because the desktop diagnostics protocol requires it.

### Late nodes and automation

The [Web Audio spec](https://webaudio.github.io/web-audio-api/#AudioParam) clamps an event time or cancel time that is
earlier than `currentTime` to `currentTime`. Replaying the original automation events on a late node therefore
restarted the curve: rendered in Helium, a track monitored 2 s into a fade read 0.80 where an always-monitored one read
0.50, and a cancelled or held lane fell back to the fader. The engine now keeps what each lane does as data and queues
it from the current time. `audio-engine-late-monitor.browser.test.ts` renders both cases and requires equal samples.

Delay compensation is resolved from every track's chain again, so a monitored track is delayed to match plug-in latency
outside its route, as on the base.

### Is the monitored-only graph worth its state?

It adds, over the base: the set of active monitors, "keep built nodes until monitoring ends", parked chain requests,
two engine flags for the master chain, and one automation record per lane. In the one pilot run below it removed 28 of
29 worklet nodes, halved render capacity and removed the underruns at the first drag.

A simpler design, not implemented: build the whole Web Audio graph on the first monitor or metronome use and keep it
until the project closes. That drops the release, park and keep-until-monitoring-ends logic. It still needs the
automation replay, and a project that has monitored once pays the full cost again. The larger simplification is to
monitor through the portable core and delete this second graph.

### What is heard when monitoring or the metronome starts and stops

Because the graph is now built late and released early, these rules hold (changed 2026-12-28):

- **Nothing passes before its effects.** A track, group, return or master with a chain leads nowhere until that chain is
  created, configured and wired. Without a chain it connects at once. No timer is involved, and recording itself never
  waits. Processors are constructed with their settings, so their first block already uses them.
- **A failed install is reported, then left out.** The usual fault notice appears and the sound then passes without the
  chain (`passUnprocessed`), rather than not at all. A newer chain, a stop or closing the project overrules an older
  install, whether that one succeeds or fails.
- **The metronome skips a beat it cannot play whole.** Clicks are scheduled only from 50 ms after the master chain is
  wired, because a processor is silent until the audio thread has built it. The next beat plays on time.
- **Tails ring out.** After the last monitor stops or the metronome goes off, the path stays for its own latency and
  tail, by the audio clock (`ring-out.ts`): first the tracks, then the master. A monitor that starts meanwhile takes the
  same nodes over. Closing the project releases everything at once.

Recorded in Helium from what reaches the speakers, three fresh browsers per side. The effect was a Utility at -36 dB, so
sound that missed it is 63 times louder. "Before" is `135eb3aa8`.

| Recorded | Base | Branch before | Branch now |
| --- | --- | --- | --- |
| Sound without the track's effect, first use | 0 ms | 37, 37, 347 ms | 0 ms |
| ... the group's | 0 ms | 37, 53, 267 ms | 0 ms |
| ... the master's | 0 ms | 37, 59, 661 ms | 0 ms |
| ... later uses | 0 ms | 0 to 2.7 ms | 0 ms |
| First metronome click | processed | without the effect | processed, one beat later |
| Click on the first beat after Play in a suspended context | missing on first use, 3 of 3 | cut or missing | whole, 3 of 3 |
| Delay heard after the monitor stops | 2.7 s | cut at the stop | 2.7 s |
| Delay heard after the metronome goes off | 2.3 s | cut at the stop | 2.3 s |
| Reverb heard after the monitor stops | no sound at all | cut or no sound | 1.7 to 1.8 s |

**The price, compared with the base:** the first monitor after opening a project is silent until its effects have loaded:
32 to 304 ms in these runs, against 0 on the base, which had loaded them when the project opened. Later monitors start
within 5.3 ms. A click less than 50 ms after the metronome is switched on is skipped; the base plays it.

The reverb row is an older defect, also on the base (since `bfaf87213`): `connectFxChain` disconnected the reverb's input
right after wiring it, so any Web Audio chain with an enabled reverb was silent. It is fixed here.

Also fixed: a send taken before the effects was lost whenever the chain behind it was rebuilt; a compressor or reverb
that was turned off was dismantled before the routing had faded; and a worklet node was leaked when its setup threw or a
recording was cancelled.

### Known limits

- The first monitor after opening a project is silent for 32 to 304 ms (as recorded) while its effects load.
- The metronome skips a beat that comes less than about 50 ms after it is switched on, if the master has effects.
- A monitor or click that starts again while its old path still rings uses the old chain until a newly added effect has
  loaded.
- If you monitor another track while the old one still rings, the old track's nodes stay until all monitoring has ended.
  An endless delay or a freeze can be heard for that long.
- The wait for a tail runs on the audio clock. While the audio context is suspended it stands still, so the nodes stay.
- The length of a tail comes from the stored settings. If automation raises a mix that is stored as 0, the tail can be cut
  after 250 ms.
- Endless feedback and frozen effects are cut after two minutes, without a fade. A track and the master each have their
  own two minutes.
- The tail length comes from `effects/timing.ts`, which gives filters no tail. They get a fixed 0.25 s, so a very
  resonant low filter can still be cut.
- Lengthening a tail while it already rings out does not extend the wait.
- Worklet files keep fixed names (`-v1.js`). A browser that still has an old copy cached would ignore the new start
  settings and begin with defaults. How the hosting caches these files was not checked.

### Closing the audio context

`closeAudioRuntime` closes exactly once, from any state. A running context first renders 50 ms so that released
processors can end. If it is not running, or stops during that time, it closes at once.

Chromium drops an `AudioWorkletNode` only after its processor has ended on the audio thread, and makes no exception for a
closed context (`AudioWorkletNode::HasPendingActivity`). So for a context that is suspended or interrupted when the
project closes, the guarantee is that it closes, **not** that its worklet nodes are freed: they can stay until the page
goes. Resuming it first is no way out, because `resume()` may wait for a user gesture for ever.

## Measured on 2026-12-28, final code (`ce4c71f9b`)

Production builds, Helium, lid open, AC power, no sleep, other processes under one core. Finished on 2026-12-29: three
valid runs per side, median (min-max).

Render load at 6 tracks:

| Measure | Base | Branch |
| --- | --- | --- |
| Render capacity before the first edit | 0.236 (0.225-0.285) | 0.250 (0.230-0.262) |
| Render capacity after the first edit (median) | 0.492 (0.490-0.492) | 0.236 (0.221-0.241) |
| Render capacity after the first edit (max) | 0.529 (0.508-0.563) | 0.294 (0.285-0.295) |
| 60 s playback render capacity (median) | 0.498 (0.486-0.509) | 0.242 (0.236-0.249) |
| 60 s playback render capacity (max) | 0.558 (0.535-0.577) | 0.362 (0.283-0.432) |
| Underruns at the first edit, events | 2 (1-3) | 0 (0-0) |
| Underruns in 60 s of playback | 0 | 0 |
| Playing CPU, % of a core | 80.5 (78.0-81.0) | 67.0 (52.2-70.1) |
| Memory open, MB | 1116 (1095-1124) | 1122 (1121-1124) |
| Memory playing, MB | 1144 (979-1163) | 1062 (1040-1064) |
| Memory after use, MB | 695 (610-715) | 687 (685-688) |
| JS heap open / after use, MB | 36.3 / 48.3 (35.6-48.3) | 35.5 / 42.8 (42.8-42.8) |
| First Play: first sound, ms | 68.4 (63.7-69.8) | 61.0 (56.4-61.7) |
| First Play: playhead moves, ms | 44.9 (43.5-45.8) | 41.7 (39.8-44.4) |
| First Play: worst frame, ms | 10.3 (10.2-16.7) | 10.3 (9.6-10.3) |
| AudioWorklet nodes created | 29 | 1 |

The render load, the underruns at the first edit and the playing CPU are clearly lower. The memory ranges overlap, so
these runs show no saving at 6 tracks. The metronome and monitoring are off in this test, so it does not show what an
active monitor or a path that is ringing out costs.

Ten open/close rounds, 6 tracks:

| After round 10 | Base | Branch |
| --- | --- | --- |
| JS heap, MB | 75.3 (63.1-75.3) | 39.6 (27.7-39.7) |
| DOM nodes | 14738 (12046-14738) | 4288 (1649-4288) |
| Canvases | 21 | 1 |
| AudioContexts still held | 11 | 0 |
| AudioWorkletNodes still held | 311 (310-312) | 0 |

In one run on each side about 2,700 DOM nodes and 11 to 12 MB of heap were freed at round 3; the cause was not looked for.

### 30 tracks, with the playback fix (2026-12-29)

On this branch alone, as on the base, `ladder-030` stops by itself after about 2 s when played from the start. So both sides
below contain the playback fix (`fix-playback-refresh-stop`, `f382c39cd`), and only one contains this branch. Same project
file, three alternating runs per side. Each run plays from the start to 60 s twice, with a 20 s pause after each. Memory in
MB, median (min-max):

| | Playback fix alone | With this branch |
| --- | --- | --- |
| Project open | 990 (983-1050) | 995 (973-1000) |
| Playing, first time at 60 s | 1568 (1491-1569) | 1523 (1508-1567) |
| Paused for 20 s, first time | 1064 (1061-1067) | 1011 (985-1017) |
| Playing, second time at 60 s | 1555 (1500-1600) | 1585 (1542-1604) |
| Paused for 20 s, second time | 1087 (1067-1097) | 1006 (996-1026) |
| JS heap after the second pause and a forced GC | 96 (92-96) | 89 (89-89) |
| Audio clock against real time | 0.53 to 0.55 | 1.00 |
| New underruns in one play to 60 s | about 20,000 | 0 |
| Play to first sound, first / second time, ms | 142 / 145 | 79 / 82 |
| Plays that stopped by themselves | 1 of 6 | 0 of 6 |

Memory while playing is the same within the spread, and 5 to 7% lower after a pause. An earlier comparison that showed more
memory with this branch had used two different copies of the project. The one stop came at 14.5 s ("missing-page"), so that
run's second "playing" value was read just after it. That fault belongs to the playback fix and is being looked at there; six
plays do not prove that this branch is free of it.

Raw data: `~/perf-interactions-results/step1/combined/memory/`.

Frame times at 30 tracks, **one run per side** (several passes in each), same project file:

| | Base | Playback fix alone | Playback fix and this branch |
| --- | --- | --- | --- |
| Scrub while paused, p95, ms | 58.3 | 49.9 | 50.0 |
| Scrub while playing, p95, ms / frames over budget | 41.7 / 49% | 41.3 / 42% | 50.1 / 68% |
| Zoom while playing | 9.7 / 3% | 9.6 / 3% | 16.8 / 15% |
| Horizontal scroll while playing | 17.2 / 46% | 16.9 / 46% | 25.0 / 68% |
| Vertical scroll while playing | 16.6 / 7% | 16.4 / 6% | 16.7 / 17% |
| Plain playback | 9.8 / 4% | 10.3 / 4% | 16.6 / 6% |
| Play after a scrub: first sound, ms | 1720 | 1634 | 97 |

**With this branch the frames are slower while playing.** The music now runs at full speed instead of about half, so in the
same time the page moves the playhead further and prepares about twice as much music. That is the likely reason, not a
proven one. With `perf-scrub` added, zoom, scroll and plain playback are back at 9 to 17 ms and 0 to 1% over budget
(horizontal scroll 43 to 47%, as on the base); scrubbing while playing stays at 33 to 41 ms, against 9.7 ms for `perf-scrub`
alone. That is being looked at.

**This branch alone** did not complete a 30-track run. Playback stopped at 1.7 to 1.9 s of the arrangement, as on the base
(2.2 s), but at full speed that is about 2 s after Play instead of about 4.

Raw data: `~/perf-interactions-results/step1/combined/split-030/`.

Raw data and tools: `~/perf-interactions-results/step1/leak/s1r/` (`record/`, `audio/`, `cycles/`, `tools/`, `dist-s1r`).
Files with `void` in their name do not count: two runs had no test project, one ran beside another benchmark.

## Measured on 2026-12-27, earlier build

Production builds with a fixture Convex URL, Helium, lid open, AC power, no sleep, 1-minute load under the harness limit
when each run started, other processes under 100% of a core during it. `base` is `fc8302aa5`.

### A leak found while measuring, fixed in `9dc1f5906`

Chromium keeps an `AudioWorkletNode`, its processor and its context until `process()` returns `false`
(`AudioWorkletNode::HasPendingActivity`, `audio_worklet_handler.cc`). Only the spectral processor ever did. A released
chain therefore kept rendering.

| One open 6-track project, metronome on and off 6 times while playing | Base | Branch `acc8c9c3b` | Branch with the fix |
| --- | --- | --- | --- |
| AudioWorkletNodes alive after each toggle | 29 every time | 1, 4, 7, 10, 13, 16, 19 | 1 every time |

So the branch as it stood was **worse than the base** here: each toggle left three running processors. With the metronome
on in each open/close round it also left three nodes and one closed context per round. The retaining path was
`Pending activities -> AudioWorkletNode -> AudioContext`. Now every processor ends on `release` (or `dispose`), the
compressor teardown sends it, and a running context renders 50 ms of silence before it closes so the processors can run.
With the metronome on, 10 rounds end with 0 contexts and 0 worklet nodes. The base keeps them.

### 1. Ten open/close rounds, 6 tracks

Each round opens, plays 3 s, drags a clip and back, and closes. Medians of 3 alternating runs per side (min-max). Read
after a forced GC. The branch is the build with the fix.

| After close | JS heap MB | DOM nodes | Canvases | Detached nodes | AudioContexts | AudioWorkletNodes |
| --- | --- | --- | --- | --- | --- | --- |
| Base, round 1 | 41.1 | 5891 (5891-5923) | 3 | 1546 (1514-1558) | 2 | 57 (56-57) |
| Base, round 5 | 56.9 (56.8-56.9) | 9823 (9823-9855) | 11 | 4608 (4568-4615) | 6 | 170 (170-172) |
| Base, round 10 | 75.4 (75.3-75.4) | 14738 (14738-14770) | 21 | 8454 (8375-8469) | 11 | 312 (311-314) |
| Branch, round 1 | 34.8 | 4288 (4288-4320) | 1 | 341 (295-358) | 0 | 0 |
| Branch, round 5 | 37.4 | 4288 (4288-4320) | 1 | 341 (295-358) | 0 | 0 |
| Branch, round 10 | 39.7 | 4288 (4288-4320) | 1 | 341 (295-358) | 0 | 0 |

Per round, base against branch: heap 3.80 against 0.54 MB, DOM nodes 983 against 0, detached nodes 766 against 0,
worklet nodes 28 against 0.

The branch's remaining heap growth, 32.6 to 39.7 MB (round 0 to 10), is the same in all three runs to within 0.05 MB
per round. Per round: 2.2, 0.8, 1.3, 0.5, 0.1, 0.05, 0.1, 1.6, 0.2 and 0.2 MB.

Heap snapshots after round 1 and round 10, compared by node id in three runs:

| Node type | Net growth |
| --- | --- |
| All nodes | 4.7 to 4.8 MB (about 6.8 MB new, 2.1 MB freed) |
| V8 compiled code (`code`) | 4.5 MB |
| Native (V8 and Blink) | 0.15 to 0.24 MB |
| JS objects, closures, strings, numbers, arrays, shapes | about 0 (e.g. 1719 objects new, 1719 freed) |

Of the code (run 1), `InstructionStream` is 3.5 MB, `TrustedByteArray` 0.47, `FeedbackVector` 0.36 and `Code` 0.20.
There are 2767 more `Code` objects, but 1 more `SharedFunctionInfo`, 0 more scripts and 10 more `BytecodeArray`: this is
machine code and type feedback for functions that were already loaded. It is held by those functions' closures
(anonymous ones about 1.1 MB, then `Zce`, `nq`, `qce` in the minified bundle), which live as long as the modules do.
The largest native additions are V8 `dependent_code` lists (`WeakArrayList`, 93 KB) and the browser's performance
timeline entries. No app object is retained per round.

Not covered: the step from round 0 to round 1 (2.2 MB, only the round 1 and 10 snapshots were kept). That the jumps in
rounds 3 and 8 are V8 optimizing hot functions is an inference, with no snapshots either side of them. Whether the growth
levels off past 10 rounds was not measured; rounds 9 and 10 still added 0.2 MB each.

Reopening after round 10, on both sides: zoom (232.36 px per bar), loop on and the shown automation lane were restored.
While playing, 8 meters were seen, the 3 tracks the sound check could verify all made sound and none was silent. Track 3
reaches the clipping level on base and branch alike (peak 0.85 overall), so the sound check now reports it instead of
failing on it. Only a local project was closed and reopened.

Raw data: `~/perf-interactions-results/step1/leak/s1l/cycles/` (`rounds-*`, `toggles-*`, `metronome-*`), tools in
`s1l/tools/`.

### 2. Render load, CPU and memory, 6 tracks (incomplete: 3 base runs, 2 branch runs)

Median (min-max), alternating. The first edit is a clip drag. Not the required three per side.

| Measure | Base | Branch with the fix |
| --- | --- | --- |
| Render capacity before the first edit | 0.269 (0.257-0.271) | 0.240 (0.237-0.242) |
| Render capacity after the first edit (median) | 0.491 (0.483-0.494) | 0.231 (0.230-0.232) |
| Render capacity after the first edit (max) | 0.533 (0.533-0.534) | 0.263 (0.263-0.263) |
| Underruns from the first edit to 12 s after | 0 (0-3) | 0 (0-0) |
| 60 s playback render capacity (median) | 0.496 (0.495-0.497) | 0.235 (0.235-0.236) |
| 60 s playback underruns | 0 | 0 |
| Playing CPU, % of a core | 79.4 (78.8-80.6) | 67.7 (66.9-68.5) |
| Memory open, MB | 1130 (1100-1130) | 1130 (1130-1130) |
| Memory playing, MB | 1070 (1060-1090) | 1100 (1030-1160) |
| Memory after use, MB | 695 (595-701) | 699 (695-702) |
| JS heap open / after use, MB | 36.3 / 48.3 (35.6-48.3) | 35.5 / 42.8 (42.8-42.8) |
| First Play: first sound, ms | 64.8 (56.4-83.5) | 61.2 (59.5-63.0) |
| First Play: playhead moves, ms | 48.3 (39.8-73.9) | 61.7 (41.7-81.8) |
| First Play: worst frame, ms | 10.4 (10.2-20.1) | 20.2 (10.4-30.0) |
| AudioWorklet nodes created | 29 | 1 |

The playhead and worst-frame medians are higher on the branch, but the ranges overlap and there are only two branch
runs. Inconclusive; repeat. Raw data: `s1l/audio/`.

## Checks

- On the code of `6a4f97c1f`, browser tests excluded: `packages/audio-engine/src` 1051 pass, `src/hooks` 929 (2 skip),
  `src/lib` 3066 (1 skip), `src/components` 217 (3 skip), 0 failures. `ce4c71f9b` then only corrected types in two test
  files; the tests that use them passed again.
- `bun run lint`: 0 warnings, 0 errors. `bun run typecheck`: no new errors (96 known).
  `bun run validate:portable-wasm` passes.
- Each audio fix has tests that failed before it. They follow the path from source to speakers
  (`live-monitor-routes.test.ts`) or run the real processors (`effects/worklet-initial-state.test.ts`).
- **Not run after these fixes:** all browser test files, including `audio-engine-late-monitor.browser.test.ts` and
  `audio-param-ramp.browser.test.ts`.

The old probe `s1l-dry.ts` was wrong, not the app: it put `gainDb` beside the effect's `state` instead of inside it, so
its marker effect ran at 0 dB. `s1r/tools/s1r-record.ts` replaces it.

After merging `origin/master` (`f1412521c`), which changed no audio engine code outside tests: lint 0 warnings and 0
errors, typecheck no new errors, `bun run ci wasm test` passes.

## Not done

- A sample-for-sample comparison of the output with `fc8302aa5`, as the acceptance test for moving the monitor and the
  metronome into the portable core. It is written but has never run in a browser, so it is not in the repository:
  `~/perf-interactions-results/step1/leak/s1r/tools/monitor-output.browser.test.ts` (belongs in `tools/performance/`).

- Three runs per side of the frame times at 30 tracks; frame times at 6 tracks.
- Recordings of a return, a sidechain, monitoring under automation, a live note and a sample preview. The return is
  covered by tests only.
- Heard or captured meters and spectrum; close and reopen of a cloud-style editor.

## Certification records that will change (not edited here)

`tools/certification/expectations.json`, gates `f-engine` (`gates[41]`) and `last-engine` (`gates[55]`), `judge.files`:

| Entry under `packages/audio-engine/src/` | Now | Becomes |
| --- | --- | --- |
| `metering-runtime.test.ts` (lines 2317, 3286) | 8 pass | remove |
| `worklet-assets.test.ts` (lines 2497, 3466) | 13 pass | 24 pass |
| `audio-runtime.test.ts` (lines 2427, 3396) | 2 pass | 9 pass |
| `audio-engine-monitor.test.ts` | absent | add, 14 pass |
| `live-mixer-monitor-graph.test.ts` | absent | add, 10 pass |
| `live-monitor-routes.test.ts` | absent | add, 42 pass |
| `effects/worklet-initial-state.test.ts` | absent | add, 8 pass |
| `effects/worklet-release.test.ts` | absent | add, 10 pass |
| `recording/recording-runtime.test.ts` | 10 pass | 13 pass |

`judge.files` goes from 103 to 107 in both gates (one removed, five added).

Other records that name changed files:

- `expectations.json` `manifest.entries`: the hash for `src/components/timeline/create-persisted-effect-state.test.ts`
  (line 50 area) and other entries for changed or deleted sources, including `metering-runtime.ts` (line 306 is a
  recorded worktree-status line).
- `tools/certification/manifest-7a.json`: `create-persisted-effect-state.test.ts` (line 34) and `useTimelinePlayback.ts`
  (line 4).
- A test removal record is needed for the 8 `metering-runtime.test.ts` tests and the meter asset test in
  `worklet-assets.test.ts` (that file also gains 12 tests), as `tools/certification/removals/` does for earlier removals.
- `src/hooks/closed-project-release.integration.test.ts` and the two browser tests are not in those two gates.

The certification run itself was not executed, so this list comes from reading the records, not from a gate result.
