# Freezes while a 30-track project plays

Measured on the Mac (Helium, 120 Hz display) on 2026-12-29 with the stress project `ladder-030`. Not measured on Windows or in the desktop app. Before and after are medians of **three alternating runs per side**, on production builds.

## What ran in the long frames

CPU profiles of a readable build. The profiler makes every number a little larger.

**The schedule refresh** (one stretch of 83 to 88 ms in each 4.8 s of plain playback). It compiled the whole project again to extend the schedule by a few seconds, although nobody had edited anything:

| Work | ms |
|---|---|
| two content fingerprints, to see that the project is the one that plays | 31 |
| copying tracks and clips into a new snapshot | 12 |
| the fingerprint of the desired state | 8.5 to 9 |
| reading and checking the stored effect and automation rows | 8 to 9 |
| the render state | 4.5 |
| finding and compiling the window, the only part that depends on time | 6 to 9 |

**Waveforms, while zooming** (1.05 to 1.15 s in each 5.2 s): `aggregateWaveformDataToBackingPixels` made an object for every value of every channel and an iterator for every pixel. The refresh fell into the same frames.

**After an edit** the first refresh took 109 to 115 ms: the full compile, then a window search that compiles several lengths. Each length counted the installed files once per Stretch render and scanned every clip for every file.

## The fix

- A refresh continues from the snapshot of the last compile while `compileInputs` returns the same object (`compileContinuation` in `src/lib/portable-playback-session.ts`). Without that input the controller compiles every time, as before.
- The inputs are taken **before** the compile. A change that lands while it runs leaves them outdated, and the next refresh compiles.
- Only a compile the session accepts is kept. An edit that was not adopted yet is still refused.
- `createPlaybackCompileInputs` holds everything the compile reads. **Whoever adds a read to `createPlaybackSnapshotCompiler` must add it there**, or a refresh keeps playing the old value.
- Saving an edit reloads the project as new objects with the same values, so the inputs are compared by value. The comparison runs on every change: a value that changed and changed back during a compile must count.
- Whether a freeze file can be read is not in memory. With a frozen track, every change of the stored project counts as a change.
- The waveform loop reads the typed arrays directly. The files a window needs are listed once.
- A local project can be open in two tabs. A save in the other tab changes the stored automation a compile reads, but nothing in this tab's memory, so tabs tell each other about their saves and each one counts as a change.

The order of a refresh, an edit and a seek did not change, and nothing was split across tasks.

## Before and after

Production builds, full interaction run, worst frame in ms, median of three runs:

| | before | after |
|---|---|---|
| playing, nothing else | 58.4 | 10.4 |
| zoom while playing | 75.4 | 10.4 |
| vertical scroll while playing | 59.4 | 10.5 |
| horizontal scroll while playing | 75.1 | 25.0 |
| scrub while playing | 10.3 | 10.4 |

Memory in MB, median of three runs. The runs before the change were taken earlier the same day, not alternating:

| | before | after |
|---|---|---|
| playing, second pass | 1,500 | 1,441 |
| after use and garbage collection | 1,019 | 987 |

## What is left

- Dragging a clip while playing had frames of 84 to 100 ms. That is fixed: see `clip-drag-freezes.md`.
- The first refresh after an edit that changes only what the session takes live (a volume, an automation lane) compiles once.
- In plain playback one garbage collection of 19 ms and one window search of 21 ms were seen in three profiled passes.
