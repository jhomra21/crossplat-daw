# Event-driven frame loop: "before" (web, current master)

Measured at `071c2a404` (PR #378), production build (`bun run build`), Helium headed 1440x900, built-in 120 Hz display (rAF 119.99 to 120.09 Hz), portable-browser backend, Mac native backend not measured.
Harness: `tools/performance/redraw-rates/run.ts --out acceptance-reports/event-driven-frame-loop/before --runs 3` (3 fresh browser processes per scenario, 6 s settle, 10 s CDP trace). The README method of `redraw-rates-2026-12-17` is unchanged.

Not committed: the 12 `*.trace.json` files (about 700 MB). Summaries, `steady.json`, `threads.json`, `*.info.json` and screenshots are here.

## Table (median of 3 runs, min to max in brackets)

| Scenario | main frames/s | committed/s | NO_UPDATE/s | NO_UPDATE share % | rAF callbacks/s | aborted ms/s | committed ms/s | steady busy ms/s |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 30track-plain | 117.5 (117.49 to 117.54) | 20.5 (20.4 to 20.51) | 97.04 (96.99 to 97.1) | 82.55 | 125.09 | 10.2 (9.85 to 31.87) | 45.88 (24.7 to 46.77) | 49.6 (48.2 to 50.62) |
| devices-plain | 117.22 (117.19 to 117.31) | 23.2 (23.1 to 23.7) | 93.99 (93.51 to 94.21) | 80.2 | 124.81 | 30.5 (10.32 to 31.22) | 25.95 (25.92 to 26.08) | 51.23 (50.76 to 51.3) |
| devices-panel | 117.07 (117 to 117.16) | 46.69 (45.8 to 47.23) | 70.38 (69.94 to 71.2) | 60.12 | 298.43 | 14.8 (14.35 to 35.33) | 70.43 (50.4 to 70.93) | 83.01 (81.02 to 83.21) |
| devices-hidden | 117.28 (117.18 to 117.37) | 22.3 (22.09 to 22.5) | 94.98 (94.68 to 95.28) | 80.99 | 124.87 | 10.62 (10.48 to 30.48) | 44.64 (25.53 to 45.41) | 49.92 (49.6 to 50.24) |

"aborted ms/s" and "committed ms/s" in this table include the one-off long tasks (some runs hit a 20 ms outlier, hence the wide ranges). The steady figures with frames of 5 ms or more excluded (`steady.json`, median of 3):

| Scenario | aborted/s | aborted mean ms | aborted ms/s | committed/s | committed ms/s |
| --- | --- | --- | --- | --- | --- |
| 30track-plain | 97 | 0.10 | 10.1 | 20.2 | 23.55 |
| devices-plain | 93.89 | 0.11 | 10.77 | 23 | 24.77 |
| devices-panel | 70.28 | 0.21 | 14.73 | 46.49 | 48.96 |
| devices-hidden | 94.88 | 0.11 | 10.62 | 22.1 | 24.21 |

## Differences from the 2026-12-17 README

* Main frames/s 117 (was 116). NO_UPDATE share still 80 to 83% in the three scenarios without the device panel.
* rAF callbacks/s is 125 in the no-panel scenarios (about 1.07 per frame: the shared loop; the spectrum poll is gone since PRs #372 to #376) against 240 before.
* **devices-panel is different.** Here the panel scenario shows Compressor and EQ Eight (`shells` in `devices-panel-*.info.json`). It now commits 46.7 frames/s (was 22.8) and runs 298 rAF callbacks/s (about 2.5 per frame). The DOM observer saw 420 `points` mutations on `polyline` in 5 s (Compressor history, 84/s, same as the old README's 85) plus the device meters. Rows other than the panel one are within noise of the old README, so the extra commits come from the open Compressor/EQ on this fixture; I did not isolate which callback (EQ decay loop, device painters, history) adds the second and third rAF callback. The old README's `devices-panel` row (22.8 commits/s) was taken with the spectrum poll and no moving device state; whether that is a behaviour change on master or a different panel state was not determined.
* `devices-plain` aborted ms/s (30.5 in the table) is skewed by a run with a long frame; the steady figure is 10.77.

## Method notes and caveats

* Load average (1 minute) at the start of each run is in `loadAtStart` of each `*.info.json`: the first runs started at 2.6 to 3.7, but `devices-hidden-3` (5.00) and `devices-panel-3` (7.21) started above the 4.0 limit, because `run.ts` checks load once at the start and the previous run's browser teardown overlaps. Those two have the highest outliers in the table. Medians are the reliable column.
* Tracing and the v8 profiler inflate absolute ms/s; compare scenarios taken the same way.
* No fixture here has moving levels (steady tone), so moving-level device costs are not exercised. A real moving-level scenario needs a fixture with dynamics; none exists, so none was added.
* `wig-device-30-moving` is dropped, as the plan says (synthetic, bypasses product painters).
* Traces live in `/tmp/frame-loop-before-traces` on the measuring machine only.
