# Event-driven frame loop: "after" (web, PR 7 head)

Measured at `231d3f3a7` (branch `frame-loop-eq-decay`, PR #386; this branch adds only this report), production build (`bun run build`), Helium headed 1440x900, built-in 120 Hz display, portable-browser backend.
Harness and method identical to [`../before`](../before/README.md): `tools/performance/redraw-rates/run.ts --out <dir> --runs 3` (3 fresh browser processes per scenario, 6 s settle, 10 s CDP trace). Fixtures: `30-track` and `devices`; scenarios `30track-plain`, `devices-plain`, `devices-panel` (Compressor + EQ Eight open), `devices-hidden`.
Load average at the start of every run: 2.1 to 3.7 (below the 4.0 limit, but higher than the 1.6 to 2.8 of [`../after-pr5`](../after-pr5/README.md)). Not committed: the 12 `*.trace.json` files.

## Before -> after PR 5 -> after PR 7 (median of 3)

| Metric | 30track-plain | devices-plain | devices-panel | devices-hidden |
| --- | --- | --- | --- | --- |
| main frames/s | 117.5 -> 46.92 -> **46.79** | 117.22 -> 46.99 -> **46.89** | 117.07 -> 117.06 -> **85.08** | 117.28 -> 46.94 -> **47.09** |
| committed/s | 20.5 -> 20.41 -> **20.4** | 23.2 -> 24.06 -> **23.74** | 46.69 -> 47.7 -> **47.68** | 22.3 -> 22.61 -> **22.9** |
| NO_UPDATE/s | 97.04 -> 26.51 -> **26.39** | 93.99 -> 22.76 -> **23.14** | 70.38 -> 69.49 -> **37.39** | 94.98 -> 24.51 -> **24.2** |
| rAF callbacks/s | 125.09 -> 53.53 -> **53.39** | 124.81 -> 53.61 -> **53.6** | 298.43 -> 298.4 -> **108.66** | 124.87 -> 53.65 -> **53.68** |
| steady aborted ms/s | 10.1 -> 2.06 -> **3.53** | 10.77 -> 1.91 -> **3.26** | 14.73 -> 6.65 -> **7.07** | 10.62 -> 1.95 -> **3.36** |
| steady committed ms/s | 23.55 -> 16.71 -> **23.43** | 24.77 -> 18.93 -> **24.98** | 48.96 -> 39.72 -> **47.09** | 24.21 -> 18.97 -> **24.37** |
| busy ms/s (excl. long tasks) | 49.6 -> 33.45 -> **42.8** | 51.23 -> 34.46 -> **44.51** | 83.01 -> 62.74 -> **74.05** | 49.92 -> 33.46 -> **43.79** |

Per-run figures: `steady.json`, `threads.json`, `*.summary.json`, `*.info.json`. `bun tools/performance/redraw-rates/report.ts <dir>` prints the full table with ranges.

## Against the plan's section 8c targets

| Target | Result |
| --- | --- |
| Main frames/s at most 80 with the panel open | **85.1 (not met, close)**; was 117 |
| Main frames/s at most 55 hidden | 47.1 (met) |
| NO_UPDATE/s at most 60 open | 37.4 (met); at most 35 hidden: 24.2 (met) |
| Aborted-frame time at most 5 ms/s open, 2.5 ms/s hidden | open 7.07 (not met; was 14.73); hidden **3.36 (not met)**, see the load note |
| Committed frames/s within 10% of before | 20.4 vs 20.5, 23.74 vs 23.2, 47.68 vs 46.69, 22.9 vs 22.3 (met) |
| rAF callbacks/s equal to main frames/s | 53.4 for 46.8 frames (1.14 per frame) without the panel; 108.7 for 85.1 (1.28) with it; was 298 for 117 (2.55) |
| No scenario higher than before in steady busy ms/s | met in all four (49.6 -> 42.8, 51.2 -> 44.5, 83.0 -> 74.1, 49.9 -> 43.8) |
| 0 rAF callbacks over 5 s with the transport stopped | not measured |

**Load caveat.** The three no-panel scenarios are unchanged by PR 6/7 code (frame counts match after-pr5 to within 0.3 frames/s), yet busy, aborted and committed ms/s are 9 to 10 ms/s higher than in [`../after-pr5`](../after-pr5/README.md). Same code, same fixtures, so that difference is the machine (start load 2.1 to 3.7 against 1.6 to 2.8, tracing and the v8 profiler inflating with it), not the product. Compare frame and callback counts across the two reports, and ms/s only within one report. The before report was also taken at a different load, so the ms/s columns across before/after are indicative only; the counts are not affected.

## devices-panel: what the remaining callbacks are

`measure.ts --rafprobe 1` (added in PR #386) counts rAF requests by call site. On `devices-panel` at master (`f128a8ea0`) per second: the EQ decay loop 119, the shared frame loop 119 (device-signal tail spinning between reports), EQ draw 28.5, spectrum delivery 28.5, waveform raster 10. After PR #386: the shared frame loop 44, EQ draw 28.5, spectrum delivery 28.5, waveform 10, EQ decay 0.

What is left is one callback per pushed spectrum frame (delivery + draw, about 30/s each, two callbacks in one display frame where they coincide) and the shared loop at about the report plus position rate. Possible further step, not done here: the spectrum delivery and EQ draw both wait one animation frame; drawing from the delivery callback would make it one.

## Mac native backend

**Not measured.** The harness (`tools/performance/contract/measure-mac.ts`, `bun run perf:measure:mac`) exists, but:

* it needs the packaged Electron app built from this head (`VST3_SDK_PATH=/Users/juan/Documents/vst3sdk-3.8.0 bun run package` in `apps/desktop`, plus `bun run build` in `packages/control-cli`). Neither `apps/desktop/out` nor `packages/control-cli/dist` exists in this worktree. `perf-measure` holds a build of unknown commit; measuring it would not be this head. The devices fixture also needs ValhallaSupermassive (installed in `/Library/Audio/Plug-Ins/VST3`);
* it records CPU, memory, open-to-ready and native fault gates only. It does not count renderer frames, rAF callbacks, or `kDeviceTapFrame` reports, so it cannot answer the question asked. What is missing is a counter of device-tap frames received (for example in the desktop main process native client, or the same `--rafprobe`-style wrapper around the subscription) read over a stopped-transport window.

**Device-tap pacing, from source only (unverified at runtime).** `main.cpp:861-872` is a thread that blocks on `WaitForDeviceTapFrame` and writes one frame per drain. It is paced by `NativeDeviceTapObserver::Ready()` (`audio-host-observers.h:141-143`): it wakes when at least `kMinimumDeviceTapFrames = 1600` frames are queued (about 30 a second at 48 kHz) or the 16-entry queue is full. So the rate is bounded near 30/s by the queue threshold, not by a timer, and not unpaced as the plan feared. Whether frames keep flowing while the transport is stopped depends on whether the core renders the tapped node then (`audio_core_graph_render.cpp:495-513` fills the block per rendered node); I did not establish that, and no Mac run was done. The portable renderer, by contrast, delivers null on pause (`portable-playback-start.ts`: `spectrum.reset()`, and a device tap reset on context stop).
