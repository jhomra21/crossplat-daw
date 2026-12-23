# Interaction frame-time check (before and after)

Answers one question: **is this build slower or heavier than the base commit, on this machine, in the interactions a user feels?**
It never reads a stored baseline. The contract harness (README.md) covers open time and steady memory; this one covers frame times
*during* scrub, Play, scroll, zoom and clip drags, and memory growth after repeated use. Code: `tools/performance/interactions/`.

## Commands

Build each side from its own commit with its own dependencies (a git worktree per commit, `bun install` and `VITE_CONVEX_URL=https://fixture.convex.cloud NODE_ENV=production bun run build` in each; without a Convex URL the production app shows an error page and never renders), so the dist directories are `<base>/dist/client` and `<candidate>/dist/client`.
The machine must be quiet: no builds, tests or other agents; the Helium window opens on screen and must stay visible and not be touched.

macOS (Helium at /Applications/Helium.app, picked up by default; `PERF_BROWSER` overrides):

```sh
bun run perf:30-track:fixture   # once per checkout, if tools/performance/fixtures lacks the archive
bun run perf:interactions -- --pilot --dist <dir>/dist/client --out /abs/pilot          # about 2 minutes, writes screenshots
bun run perf:interactions:compare -- --base <base>/dist/client --candidate <cand>/dist/client --out /abs/compare
```

Windows (PowerShell; Helium at `C:\Users\jhonr\AppData\Local\imput\Helium\Application\chrome.exe` is the default):

```powershell
bun run perf:30-track:fixture
bun run perf:interactions -- --pilot --dist <dir>\dist\client --out C:\abs\pilot
bun run perf:interactions:compare -- --base <base>\dist\client --candidate <cand>\dist\client --out C:\abs\compare
```

`PERF_ONLY=<text>` limits a run to the interactions whose name contains the text (play-press always runs), for example `PERF_ONLY=drag-across`; use it to bisect one interaction, not for the verdict.
`run.ts` measures one build (`--runs`, `--memory-runs`, `--trace-runs`, `--passes`, `--expect-hz`, `--screenshots`). `compare.ts` runs
`--pairs` (default 5, minimum 3) frame runs and memory runs per side plus `--trace-pairs` (default 3) trace runs, alternating base, candidate, base, candidate,
after one discarded warm-up run per side. It prints a table and exits 1 when the candidate is clearly worse (FAIL, or INVALID if the runs are not comparable).
Results: `<out>/report.txt`, `report.json`, and `<side>-<kind>-<n>/result.json` per run. Never compare numbers between macOS and Windows.

## What is measured

Each run is a fresh headed Helium process with a private temporary profile, the 30-track fixture imported and opened, driven with trusted
CDP input (`Input.dispatchMouseEvent`) at 120 events per second. Interactions, each paused and playing where it makes sense:
scrub the ruler; press Play; wheel-scroll horizontally and vertically; Ctrl+wheel zoom in then out; drag a clip along its track and to another track (and put it back);
plain playback. Every gesture is checked: the playhead must follow the pointer, the viewport must scroll, the clip width must change, the clip start or lane must change and be restored, the playhead must advance in plain playback. A gesture that did nothing fails the run.

| Metric | Meaning |
| --- | --- |
| `<interaction>.p50Ms/p95Ms/p99Ms/worstMs` | Spacing of `requestAnimationFrame` callbacks during the gesture (pooled over the passes of a run). |
| `.overBudgetShare` | Share of frames whose spacing is above 1.5 x the display budget (a skipped vsync). Budget = 1000 / measured refresh rate. |
| `.fps` | Frames per second over the window. |
| `.longTaskCount/.longTaskMs` | Main-thread tasks over 50 ms (Long Tasks API) per pass. |
| `play-press.firstPlayheadMs` | Click release to the start of the frame after the first frame that shows a moved playhead. |
| `play-press.firstAudioMs` | Click release to the first non-silent sample at the audio output (an AnalyserNode tap connected only for this press). Includes the device's output latency. |
| `play-press.worstFrameMs` | Longest frame in the second after the press. |
| `<interaction>.droppedShare` | Trace runs only: compositor frames reported dropped (`PipelineReporter` `STATE_DROPPED`) over all reported frames. |
| `memory.idleMb/playingMb/afterRepeatMb/growthMb` | Whole browser process tree: idle after open, 10 s into playback, and after three more passes of all interactions then stop. macOS: `footprint`; Windows: private working set (CIM). |
| `memory.heapIdleMb/heapAfterRepeatMb/heapGrowthMb` | JS heap after two forced GCs. |
| `cpu.playingPercent` | CPU of the tree over a 15 s window of playback, percent of one core. |

Tracing runs separately from frame runs, and the process tree is read with DevTools detached, so neither adds to the other's figures.
The in-page recorder stores one timestamp per frame and reads everything else after the window closes.

## How this check could mislead, and what is done about it

| Risk | Handling |
| --- | --- |
| Hidden, occluded or throttled window gives low steady fps | Launched headed with backgrounding, occlusion and timer throttling disabled, focus emulated, page brought to front. The idle rAF rate is measured first; if it is not close to a real display rate, or the page is not `visible`, the run fails. Each recorded window also checks `visibilityState`. |
| Wrong refresh rate / budget | Rate measured per run (median rAF spacing, snapped to the nearest known display rate), budget derived from it. `--expect-hz` pins it. The comparer refuses (INVALID) when runs disagree. Frames are judged against 1.5 x budget because rAF is vsync-quantised. |
| Gesture that misses | Each interaction verifies its effect from page state (see above); a no-op fails the run. |
| Cold caches and JIT | One discarded warm-up run per side, plus one discarded warm-up pass in each run. |
| Order effects, drift | Strict base/candidate alternation, a fresh process and profile per run. Slow machine drift still touches the second side of each pair slightly; the self-comparison in the proof section shows how much. |
| Background load | Refuses to start above load 2.0 (macOS); every run records CPU of all other processes. A run above 100% of a core is discarded and repeated (3 attempts), otherwise the comparison is INVALID. |
| rAF hides compositor drops | rAF only times the main thread's callbacks. Trace runs add the compositor's own presented/dropped report. A drop by raster or GPU swap shows only there. |
| Measuring overhead | rAF recorder stores one number per frame; tracing and process-tree reads run in other runs; CDP is detached while memory is read. |
| Mixed machines | Result files record platform and memory kind; never compare across systems. |

## Verdict rule

Per metric, base samples B and candidate samples C (one value per run, at least 3 each). `shift` = median(C) - median(B), signed so that positive is worse.
A metric is **worse** (or **better**) only when |shift| exceeds both the measured noise and the metric's floor, otherwise **no clear difference**:

```
threshold = max( 1.5 x max(range(B), range(C)),  absolute floor,  relative floor x median(B) )
```

`range` is max minus min over the runs of one side: the run-to-run noise measured in this very comparison, so a noisy machine widens its own threshold.
The floors stop a lucky tight set of 3 from flagging a trivial shift. Gated metrics (marked `*`) decide the result: p95 frame time, worst frame, fps, long-task time, over-budget share, dropped share,
play-press timings, memory (idle, playing, after repeat, JS heap) and CPU. Result: FAIL if any gated metric is worse; IMPROVED if none is worse and one is better;
otherwise NO CLEAR DIFFERENCE. Floors and calibration: see below.

To judge a finished comparison again with the current rules, without a browser: `bun tools/performance/interactions/rejudge.ts <comparison directory>`.
It reads each `<side>-<kind>-<n>/result.json`, prints the metrics that are worse or better, and exits 1 on FAIL or INVALID.
Until fps, worst frame and long-task time were gated, master against release-fixes read IMPROVED although drag-across got worse
(fps 102.7 to 98.6 paused, 102.9 to 98.6 playing; long tasks 553 to 697 ms and 569 to 694 ms, shifts far above their limits of about 3 fps and 28 ms);
`rejudge.ts` on the stored runs now gives FAIL naming drag-across-paused/playing fps and longTaskMs. The stored `self` and `slow` comparisons
were recorded with an earlier, shorter drag-across gesture (about 190 frames per run against 349 in master-vs-rf), so they show the gate does not fire on noise (self: NO CLEAR DIFFERENCE)
and does fire on a real slowdown (slow: FAIL), but not on the final gesture. Re-record them before relying on them as calibration.

### Calibration (macOS, 120 Hz display, 30-track fixture)

- Self-comparison (release-fixes against itself, 3 frame, 3 memory and 3 trace runs per side): NO CLEAR DIFFERENCE. Largest shifts of gated metrics:
  memory after repeat 8 MB (limit 133 MB), scroll-v-paused p95 6.3 ms (limit 9.75 ms), play-press first playhead 5 ms (limit 21.6 ms), first audio 4.6 ms (limit 8.3 ms).
- Slowdown proof: a 12 ms busy loop on every capture-phase pointermove (never committed, injected into a copy of the build) gives FAIL on scrub, drag-along and drag-across,
  paused and playing: p95 about 10 ms to 40-90 ms, over-budget share 0.01 to 0.4-0.5, dropped share 0.14 to 0.7.
- Input is sent open-loop: events are issued on the pointer-rate clock and not awaited one by one. CDP answers an input event only after the page handled it, so awaiting
  each event lets a slow page slow its own input down and hides the slowdown (measured: the same 12 ms loop showed no change in drag p95 with awaited input).
- Across-lane drag: the clip is dragged to the other lane and back before release. Dropped on a clip in another lane, master removes the dragged clip and the branch keeps it.
- Known noise: playing memory ranges up to about 90 MB between runs, play-press timings a few ms, compositor dropped share is bimodal in scrub traces.
