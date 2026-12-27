# Step 1: closed projects and the unused Web Audio effect set

Date: 2026-12-24. Base: `fc8302aa5`.

**Status: not ready to merge.** Code, non-browser suites and browser tests are checked. The repeated before/after
production measurements, the recorded-output comparison and the 10-round close acceptance were **not run**: the lid
closed before the first measurement run could start.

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
connects, so by code reading (`ensureTrackNodes` connects input straight to post-FX until the chain installs) the first
moments of monitoring can pass **without the track's effects**, and the first metronome clicks without the master chain.
The length of that window was not measured. Measure it before merging.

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

The branch's remaining heap growth: snapshots after round 1 and round 10 differ by 5.0 MB, of which about 4.8 MB is V8
compiled code (`InstructionStream`, `TrustedByteArray`, `FeedbackVector`, `Code`). The rest is mainly the browser's
performance timeline entries. No app object class grows. Whether the code growth levels off past 10 rounds was not
measured.

Reopening after round 10, on both sides: zoom (232.36 px per bar), loop on and the shown automation lane were restored.
While playing, 8 meters were seen, the 3 tracks the sound check could verify all made sound and none was silent. Track 3
reaches the clipping level on base and branch alike (peak 0.85 overall), so the sound check now reports it instead of
failing on it. Only a local project was closed and reopened.

Raw data: `~/perf-interactions-results/step1/leak/s1l/cycles/` (`rounds-*`, `toggles-*`, `metronome-*`), tools in
`s1l/tools/`.

## Checks

- Non-browser tests, run per directory as `tools/ci/run-local.ts` does, base against branch: `packages/audio-engine/src`
  954 pass / 969 pass, `src/hooks` 922 / 929 (2 skip), `src/components/timeline` 184 / 184 (3 skip), `src/lib`
  3066 / 3066 (1 skip). 0 failures on both sides. (All four directories in one process fail hundreds of tests on the
  base with "Attempted to assign to readonly property", so do not run them that way.)
- Each review fix was undone in turn and at least one test failed for each of the 16.
- Browser tests (Helium, lid open, one run each): 15 of 16 affected files pass on the branch, including
  `audio-param-ramp`. `recording-lifecycle.browser.test.ts` fails on base and branch alike ("Inspected target navigated
  or closed"), so that monitoring path has no browser coverage here.
- `bun run lint` and `bun run typecheck`: see the branch's final report.

## Before and after: one pilot run only

**Exploratory: one run per side, not medians, no spread.** 6-track project (`ladder-006` from branch `perf-stress`),
production builds, Helium, lid open. The branch build is at `acc8c9c3b`.

| Measure | Base | Branch |
| --- | --- | --- |
| Render capacity before the first edit (median) | 0.25 | 0.24 |
| Render capacity after the first clip drag (median / max) | 0.48 / 0.53 | 0.23 / 0.26 |
| Underruns from the first drag to 12 s after | 5 (26.7 ms) | 0 |
| 60 s playback: render capacity (median / max) | 0.49 / 0.57 | 0.23 / 0.28 |
| 60 s playback: underruns | 0 | 0 |
| AudioWorklet nodes created | 29 (8 of them meters, 1 portable core) | 1 (portable core) |

Branch only, so no comparison: open 999 MB, playing 1054 MB, after use 693 MB, JS heap 35.4 then 42.7 MB, playing CPU
67% of a core. The base pilot ran before the probe recorded memory.

Raw data: `~/perf-interactions-results/step1/leak/s1h/` (`pilot/`, `browser-tests/`, `suites/`, `tools/`).
To resume the measurements: `sh tools/measure.sh ladder-006`, then `ladder-030`. It needs the scratch harness in
`/tmp/s1h/harness` (branch `perf-stress` tools, extended edit checks off, plus `tools/s1h-audio.ts`) and the two builds
in `/tmp/s1h/dist-base` and `/tmp/s1h/dist-branch`.

## Not done

- Three or more alternating before/after runs at 6 and 30 tracks: render load, dropouts, playing CPU, frame times for
  scrub and drag, first sound after Play, memory when open, playing and after use.
- Recorded or captured output, base against branch: playback with effects, sends, group and sidechain; recording monitor
  with effects and automation; metronome through master volume and chain; live notes; sample preview; meters; spectrum.
- 10 open/close rounds per side (heap, DOM nodes, canvases, detached nodes, AudioContexts, AudioWorkletNodes), reopen
  with saved view and samples, and close/reopen of a cloud-style editor.
- The cause of the earlier growth (portable core nodes up to 9 after one drag on the base; 105 worklet nodes after 4
  cycles on an early Part 1 build). The branch pilot created one portable core node through a drag and 60 s of
  playback; open/close cycles were not run on it.

## Certification records that will change (not edited here)

`tools/certification/expectations.json`, gates `f-engine` (`gates[41]`) and `last-engine` (`gates[55]`), `judge.files`:

| Entry under `packages/audio-engine/src/` | Now | Becomes |
| --- | --- | --- |
| `metering-runtime.test.ts` (lines 2317, 3286) | 8 pass | remove |
| `worklet-assets.test.ts` (lines 2497, 3466) | 13 pass | 12 pass |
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
  `worklet-assets.test.ts`, as `tools/certification/removals/` does for earlier removals.
- `src/hooks/closed-project-release.integration.test.ts` and the two browser tests are not in those two gates.

The certification run itself was not executed, so this list comes from reading the records, not from a gate result.
