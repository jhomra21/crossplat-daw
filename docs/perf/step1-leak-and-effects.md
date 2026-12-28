# Step 1: closed projects and the unused Web Audio effect set

Date: 2026-12-24. Base: `fc8302aa5`.

**Status: not ready to merge.** The 10-round close acceptance passed (2026-12-27) after a leak fix. The 6-track audio
and memory runs are one short of three per side. The 30-track runs, the dry-sound window, the recorded-output comparison
and the frame times are **not measured**: the machine's run lock was taken by other work for hours, then the lid closed.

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

### Not verified, could be user-visible

On the base, effects were already installed when monitoring started. Now their worklets install when the monitor
connects, and by code reading `ensureTrackNodes` connects the input straight to post-FX until the chain installs
(`createdInput` branch in `live-mixer-runtime.ts`); `applyPending` in `master-fx-runtime.ts` likewise connects the master
input to the output before the master chain installs. So the first moments of monitoring can pass **without effects**,
and the first metronome click without the master chain. **The length of that window is still not measured.**

A recording probe exists (`s1l/tools/s1l-dry.ts`) but is not yet trustworthy: its three pilot runs on the branch read the
source at full level (0.5) for the whole 1.2 s, so the Utility effect meant to mark processed sound never applied. The
cause (probe or app) was not found. Do not read its zero "dry" times as a result. Next: run it on base and branch and
check that the effect node is created.

## Measured on 2026-12-27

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

- Engine suite after the fix (`packages/audio-engine/src`, browser tests excluded): 982 pass, 0 fail, 104 files.
- `bun run lint`: 0 warnings, 0 errors. `bun run typecheck`: no new errors (96 known).
- The new processor and close-tail tests failed before their fixes (10 of 11 processors; the running-context close).
- **Not run after the fix:** `audio-engine-late-monitor.browser.test.ts` and `audio-param-ramp.browser.test.ts`.
- Earlier, on `acc8c9c3b`: non-browser suites of `src/hooks` 929 pass (2 skip), `src/components/timeline` 184 (3 skip),
  `src/lib` 3066 (1 skip), 0 failures; 15 of 16 affected browser test files passed, and
  `recording-lifecycle.browser.test.ts` failed on base and branch alike ("Inspected target navigated or closed").

## Not done

- Item 2: the third 6-track branch run; all 30-track runs.
- Item 3: the length of the dry window on base and branch.
- Item 4: recorded output, base against branch (effects, sends, group, sidechain; monitoring with automation; metronome
  through master volume; live note; sample preview). Nothing recorded. The processor fix also needs this check: it
  changes all ten processors' teardown.
- Item 5: frame times for paused scrub, scroll and zoom at 6 and 30 tracks.
- Heard or captured meters and spectrum; close and reopen of a cloud-style editor.

To resume, lid open: `sh /tmp/s1l/queue2.sh` (also copied to `~/perf-interactions-results/step1/leak/s1l/tools/`, with the
harness in `s1l/harness` and builds `s1l/dist-base`, `s1l/dist-branch3`, the branch with the fix). Copy the tools back
into the harness's `tools/performance/` first if `/tmp` was cleared.

## Certification records that will change (not edited here)

`tools/certification/expectations.json`, gates `f-engine` (`gates[41]`) and `last-engine` (`gates[55]`), `judge.files`:

| Entry under `packages/audio-engine/src/` | Now | Becomes |
| --- | --- | --- |
| `metering-runtime.test.ts` (lines 2317, 3286) | 8 pass | remove |
| `worklet-assets.test.ts` (lines 2497, 3466) | 13 pass | 23 pass |
| `audio-runtime.test.ts` (lines 2427, 3396) | 2 pass | 4 pass |
| `audio-engine-monitor.test.ts` | absent | add, 14 pass |
| `live-mixer-monitor-graph.test.ts` | absent | add, 10 pass |

`judge.files` goes from 103 to 104 in both gates (one removed, two added).

Other records that name changed files:

- `expectations.json` `manifest.entries`: the hash for `src/components/timeline/create-persisted-effect-state.test.ts`
  (line 50 area) and other entries for changed or deleted sources, including `metering-runtime.ts` (line 306 is a
  recorded worktree-status line).
- `tools/certification/manifest-7a.json`: `create-persisted-effect-state.test.ts` (line 34) and `useTimelinePlayback.ts`
  (line 4).
- A test removal record is needed for the 8 `metering-runtime.test.ts` tests and the meter asset test in
  `worklet-assets.test.ts` (that file also gains 11 tests), as `tools/certification/removals/` does for earlier removals.
- `src/hooks/closed-project-release.integration.test.ts` and the two browser tests are not in those two gates.

The certification run itself was not executed, so this list comes from reading the records, not from a gate result.
