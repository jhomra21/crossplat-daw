# Performance measurement contract

How the performance rewrite (docs/plans/perf-rewrite.md section 1) is measured, and how a change is held to the targets.
Everything here is a harness: the product only gains four inert `performance.mark` calls (`src/lib/perf-marks.ts`) and one
main-process log stamp (`session-committed`, `apps/desktop/benchmark-startup-stage.ts`). Both do nothing unless a harness enables them.

## What is measured

| Metric | Definition |
| --- | --- |
| **Open to ready** (primary) | The **first open of each timing launch** (openIndex 0; 5 samples per set), from the `daw:project-open-start` mark (the click on the project row in the dashboard) to the audio being ready to play. Web: the `daw:ready-to-play` mark at the end of the portable session commit. Mac: the first native `commitTransaction` after the open whose committed graph holds all of the fixture's tracks (31 or 33; an earlier partial commit does not count), stamped by the main process (`[benchmark-startup] session-committed epochMs=... tracks=...`) on the same wall clock as the renderer mark. Before the click, the harness waits for the dashboard's own commit (the first stamp after `daw:landing-ready`), so that commit is never taken for the project's. Later opens of a launch (openIndex 1 and 2, 10 samples) are the secondary `openToReadyRepeatMs`: reported, never gated, never part of validity. |
| Page load to editor interactive (secondary) | Navigation start of a fresh load of the opened project to the `daw:editor-interactive` mark (the timeline ruler's first settled render). |
| Memory | macOS `footprint` (phys_footprint) summed over every process of the app or browser tree, and per process type. Median of 6 samples taken 5 s apart, starting 30 s into playback. Idle (project open, not playing, after 30 s) is the median of 3 samples taken 1 s apart. |
| CPU | Process CPU-time delta of the whole tree over a 60 s window that starts 30 s into playback, as percent of one core, per process type. The primary web number is renderer + GPU process. |
| JS heap | `Runtime.getHeapUsage` after two forced GCs, in a separate launch. |
| Native gates (Mac) | Delta over the playing window of `deadlineMisses`, `rejectedBlocks` and the audio worklet fault count from `host diagnostics-v2`. All must be 0. |
| Clock drift (web) | Audio clock against wall clock over the window; must stay at most 70 ms. |

Opening a project needs a Play press in a browser (the audio context cannot start without one), so the harness arms a
page-side observer that presses Play the moment the opened project is complete (31 or 33 tracks and clips present). No
harness polling is inside the timed interval, but the interval does include that first Play preparation. The Mac interval
ends at the first native session commit after the open; the same commit path is used by the first Play.

No DevTools session is attached while memory or CPU is measured: the harness sets up with CDP, presses Play, detaches,
waits 30 s, and measures from outside with `ps` and `footprint`. Timing runs and the heap run keep CDP attached, in separate launches.

## Sets, validity and noise

* **Open to ready**: per fixture, one warm-up launch first (stored as `discarded-timing-<n>.json` with reason `warm-up`, in the first set's directory, never counted). A set is then 5 timing launches; each launch does 3 timed opens, going back to the dashboard between opens (and, on the Mac, waiting for the dashboard's own commit before every open). Each sample carries its `openIndex` (0..2). First opens differ systematically from later ones (web: about 550 ms against about 470 ms), so the primary `openToReadyMs` of a set is its 5 first opens only; the other 10 are `openToReadyRepeatMs`, and `openToReadyMedianByIndex` keeps the median of every position.
* **Window and heap runs**: a set is 3 window launches (memory, CPU, native gates, drift) and 1 heap launch. `--runs N` overrides the timing and the window count.
* A set is **valid** only if the interquartile range (linear-interpolated quartiles) is <= 15% of the median for every primary metric, and no kept run is above the foreign CPU limit. min, max, spread and iqr are stored for every metric.
* **Machine load**: once at the start of a target's recording the 1-minute load average must be <= 2.0 (it waits up to 10 minutes, then fails). After that the machine is judged per run by **foreign CPU**: the CPU time of all processes outside the launched app or browser tree and outside the harness's own tree (its `ps`/`footprint` calls and helpers), excluding WindowServer, coreaudiod and kernel_task, which the app depends on; other apps and builds count. It is in percent of one core, over the 60 s window (window runs) or over the launch (timing and heap runs). A run above 100% is stored as `discarded-<kind>-<n>.json` (with the reason) and repeated, at most 2 times; if the third attempt is still above the limit it is kept, counted in `keptOverForeignLimit` and the set is invalid. The top five foreign processes (name and percent) are kept in each run's `detail.foreignTop`, so a discard can be explained. The limit (`foreignCpuLimitPercent`), the discarded runs and the 1-minute load average of every run are stored in the summary. `PERF_SMOKE=1` skips the start-of-recording load refusal for debugging the harness only; such output is marked `smoke` and the gate rejects it.
* **Bounded steps**: every spawned command (`ps`, `footprint`, git, sysctl, the control CLI) and every DevTools call has a time bound, and each step of a run logs a `[phase ...] <run>: <step>` line first, so a hang names its step. A run in which a step times out is stored as `discarded-<kind>-<n>.json` with the step as its reason and repeated under the same retry rule as a foreign-CPU discard; a run that times out on all 3 attempts fails the recording. Every run's JSON, kept or discarded, is written when that run finishes. `footprint` (and `sample`, `vmmap`) block forever when macOS task-port access is wedged; the harness then fails after 3 x 20 s with `footprint -p <pid> timed out` instead of hanging. `PERF_ONLY_TIMING=1` records the timing launches alone.
* **Two sets in one invocation**: `--sets 2` alternates launches between set 1 and set 2 (1, 2, 1, 2, ...) for every run kind and writes `<out>/before-1/` and `<out>/before-2/` (`--set-name after` renames the prefix), each with its own `summary-<target>.json`. Without `--sets` one set is written straight into `<out>`.
* The commit, machine string and fixture hashes are read when the recording starts (each lookup has a 10 s timeout and is recorded as `unavailable` if it fails), so writing the summary cannot hang. Every phase prints `[phase <ISO time>] ...`.

## Fixtures

* `30-track-v2`: the 31-track audio project (`bun run perf:30-track:fixture`). It is **not byte-reproducible** (random asset ids), so the sha256 of the archive each set used is stored in its summary.
* `30-track-devices-v1`: 33 tracks with Compressor and EQ on 8 tracks, Reverb and Delay on 4 each, and Synth, Drum Rack and Sampler instrument tracks. Byte-reproducible; `bun run perf:devices:fixture` verifies `tools/performance/fixtures/30-track-devices-v1.dawproject.sha256`. The Mac run additionally adds ValhallaSupermassive through the Effects browser (it must be installed in `/Library/Audio/Plug-Ins/VST3`); the web run skips the VST3.

## Commands

Machine: quiet (`uptime` 1-minute load average <= 2.0), no other builds, tests or simulators running; only the agent session driving the run.
Helium is the browser for the web run (`PERF_BROWSER` overrides it); it is launched headed with a private profile, so the user's own browser is untouched.

```sh
bun install
AGENT_BROWSER_EXECUTABLE_PATH=/Applications/Helium.app/Contents/MacOS/Helium bun run perf:30-track:fixture
AGENT_BROWSER_EXECUTABLE_PATH=/Applications/Helium.app/Contents/MacOS/Helium bun run perf:devices:fixture
bun run build
(cd packages/control-cli && bun run build)
(cd apps/desktop && VST3_SDK_PATH=<vst3sdk> bun run package)

OUT=$PWD/acceptance-reports/perf-contract/<name>
bun run perf:measure:web -- --out $OUT --skip-build
bun run perf:measure:mac -- --out $OUT
bun run perf:gate -- --before <stored out dir holding before-1 and before-2> --after $OUT/after-1
```

`--before` takes a parent directory holding both before sets, or is given twice (`--before <dir1> --before <dir2>`). The before value of a metric is the median of the two sets' medians; the gate fails if either before set is missing.

To rebuild the summaries of a stored recording with the current rules, without measuring (writes a new directory, never the originals):

```sh
bun tools/performance/contract/resummarize.ts --resummarize <new dir> <recording dir>
```

`--fixture 30-track|devices|both`, `--runs N` and `--sets N` shape a run. Each launch writes `<target>-<fixture>/<kind>-<n>.json`; each target writes `summary-<target>.json` per set.

To record web then mac, two interleaved sets each, detached, with a completion signal:

```sh
tools/performance/contract/record.sh $OUT [--fixture 30-track]
```

It sets `PATH` and the Helium path, runs web with `--skip-build` and mac with `--sets 2`, and on every exit (also on failure) writes `$OUT/status.json` (start and end time, exit code per target, `valid` of every set) and, if `PERF_NOTIFY_URL` is set, POSTs it there with curl. If the status cannot be built, it still writes and POSTs `{startedAt, exitCodes, statusError}`.
`perf:gate` passes only if every primary metric of every target and fixture (open to ready is the first-open metric) is at most 50% of the before value (median of the two before sets' medians), the after sets are valid (interquartile range <= 15% of the median for every primary metric), and there are no native deadline misses, rejected blocks or worklet faults, and web clock drift stays within 70 ms.
