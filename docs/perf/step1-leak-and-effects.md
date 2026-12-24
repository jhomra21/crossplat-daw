# Step 1: closed projects and the unused Web Audio effect set

Date: 2026-12-23. Base: `fc8302aa5`.

**Status: not ready to merge.** The code and unit/integration tests are done. The before/after production measurements,
the 10-round close acceptance, and the browser proof of sound, monitoring, live notes, previews and meters were not run:
the laptop lid was closed when they were due, and browser runs are not valid then.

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

Behaviour change: the monitor path no longer adds delay to match plug-in latency on tracks outside its route.

## Checks

- Non-browser tests under `packages/audio-engine/src`, `src/hooks`, `src/components/timeline`, `src/lib`:
  5027 passed; 87 unique failing names, none timeouts, each also failing on the base (base run: 92). That base run
  overlapped a system sleep (4212 s, 10 timeouts). 79 of the failures are in `portable-wasm-host.test.ts`, which failed
  the same way on the base when run on its own; the other 8 were compared only against the slept run.
- `bun run lint`: 0 warnings, 0 errors. `bun run typecheck`: no new errors (96 known).
- New tests failed before their fixes: `closed-project-release.integration.test.ts`,
  `live-mixer-monitor-graph.test.ts`.
- Existing mixer tests now attach a monitor before mixing tracks, because track effects need one.

## Browser observations (exploratory, one run each, lid open)

Base, 6-track stress project (worklets created on the page):

| Stage | AudioContexts | AudioWorkletNodes |
| --- | --- | --- |
| Open | 0 | none |
| After Play | 1 | meter 1, utility 1, compressor 1, limiter 1, portable core 1 |
| After first clip drag | 1 | meter 8, portable core 9, Web Audio device processors 18 |

The same probe was not run on the candidate.

Open/close cycles on an early Part 1 build (before the cached-data change in `useConvexQuery`, without Part 2; the base
was not run with this harness):

- 4 cycles: DOM nodes 4065 then 4070, listeners 401, 1 canvas after every close; JS heap 30.9, 33.2, 34.5, 34.8,
  36.2 MB.
- 3 cycles: JS heap 30.9, 33.2, 22.7, 23.0 MB.
- AudioWorkletNodes grew 21, 49, 77, 105. Part 2 should remove most of these (inference, not measured).

Raw data: `/Users/juan/perf-interactions-results/step1/leak/`.

## Not done

- Before/after medians on production builds: memory, render capacity and dropouts, playing CPU, frame times.
- 10 open/close rounds with DOM nodes, canvases, detached nodes, AudioContexts and worklets; reopen with saved view
  state and samples.
- Recorded-output comparison of playback; heard or captured monitoring, live notes, previews; moving meters.
- Browser tests (`*.browser.test.ts`), including the changed `audio-param-ramp.browser.test.ts`.
- `tools/certification/expectations.json` still lists the deleted metering tests.
