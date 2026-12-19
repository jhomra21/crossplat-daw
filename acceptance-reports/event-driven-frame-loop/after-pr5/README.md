# Event-driven frame loop: "after PR 5" (web, playhead on position events)

Measured at `cefc16c56` (branch `frame-loop-playhead`, on top of #383), production build (`bun run build`), Helium headed 1440x900, built-in 120 Hz display, portable-browser backend, Mac native backend not measured.
Harness and method identical to [`../before`](../before/README.md): `tools/performance/redraw-rates/run.ts --out acceptance-reports/event-driven-frame-loop/after-pr5 --runs 3` (3 fresh browser processes per scenario, 6 s settle, 10 s CDP trace). Load average at the start of every run was 1.6 to 2.8 (below the 4.0 limit).

Not committed: the 12 `*.trace.json` files (about 600 MB, kept in `/tmp/frame-loop-after-traces` on the measuring machine).

## Before / after (median of 3 runs)

| Scenario | main frames/s | committed/s | NO_UPDATE/s | rAF callbacks/s | steady aborted ms/s | steady committed ms/s | steady busy ms/s |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 30track-plain | 117.5 -> **46.92** | 20.5 -> 20.41 | 97.04 -> **26.51** | 125.09 -> 53.53 | 10.1 -> **2.06** | 23.55 -> 16.71 | 49.6 -> **33.45** |
| devices-plain | 117.22 -> **46.99** | 23.2 -> 24.06 | 93.99 -> **22.76** | 124.81 -> 53.61 | 10.77 -> **1.91** | 24.77 -> 18.93 | 51.23 -> **34.46** |
| devices-hidden | 117.28 -> **46.94** | 22.3 -> 22.61 | 94.98 -> **24.51** | 124.87 -> 53.65 | 10.62 -> **1.95** | 24.21 -> 18.97 | 49.92 -> **33.46** |
| devices-panel | 117.07 -> 117.06 | 46.69 -> 47.7 | 70.38 -> 69.49 | 298.43 -> 298.4 | 14.73 -> **6.65** | 48.96 -> 39.72 | 83.01 -> **62.74** |

Per-scenario ranges are in `summary` output of `report.ts`; `steady.json` and `threads.json` have the per-run figures.

## Against the plan's section 8c targets

| Target | Result |
| --- | --- |
| Main frames/s at most 55 hidden | 46.9 (met) |
| Main frames/s at most 80 with the panel open | **117 (not met)**: the open panel is unchanged, see below |
| Aborted NO_UPDATE frames/s at most 35 hidden | 22.8 to 26.5 (met) |
| Aborted NO_UPDATE frames/s at most 60 open | **69.5 (not met)**, same cause |
| Aborted-frame time at most 2.5 ms/s hidden | 1.9 to 2.1 (met) |
| Committed frames/s within 10% of before | 20.41 vs 20.5, 24.06 vs 23.2, 22.61 vs 22.3, 47.7 vs 46.69 (met; the playhead did not get slower) |
| Steady busy ms/s lower in every scenario | 49.6->33.5, 51.2->34.5, 49.9->33.5, 83.0->62.7 (met) |
| rAF callbacks/s equal to main frames/s | 53.6 callbacks for 46.9 frames in the no-panel scenarios (about 1.14 per frame); 298 for 117 in the panel scenario |
| `aria-valuenow` writes on the ruler | not measured separately; committed frames/s are unchanged, and each committed frame is one playhead publish |
| 0 rAF callbacks over 5 s with the transport stopped | not measured here |

## What stays open

`devices-panel` shows Compressor and EQ Eight. Its 117 frames/s and 298 rAF callbacks/s did not move: the before report already noted 2.5 callbacks per frame there, and the plan's section 6 (the EQ decay loop in `Eq.tsx`, PR 7) is the remaining display-rate loop. The panel scenario's other costs did drop (aborted ms/s 14.7 -> 6.7, busy 83.0 -> 62.7).
