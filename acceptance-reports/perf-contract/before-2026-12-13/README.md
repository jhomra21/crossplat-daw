# Performance "before" baseline, 2026-12-13

This is the stored baseline that the performance rewrite (docs/plans/perf-rewrite.md) is gated against. The contract it follows is
[tools/performance/contract/README.md](../../../tools/performance/contract/README.md). Run `bun run perf:gate -- --before acceptance-reports/perf-contract/before-2026-12-13 --after <after dir>`.

Machine: Apple M3 Pro, 12 CPUs, 18 GB RAM, macOS (darwin 27.2.0). Web runs in Helium; Mac runs in the packaged app.
Web sets were recorded with harness 8b82f99 and resummarized under the first-open rule (4a89954). Mac sets were recorded with harness b35cf5f, whose app stamps the track count of each native commit.

## Primary metrics (median of each set)

| Target / fixture | Open to ready, first open | Memory while playing | CPU while playing | Valid |
| --- | --- | --- | --- | --- |
| Web 30-track | 551 / 558 ms | renderer 618 / 695 MB | renderer + GPU 59.9 / 60.3% | yes / yes |
| Web devices | 712 / 697 ms | renderer 741 / 743 MB | renderer + GPU 75.1 / 73.9% | yes / yes |
| Mac 30-track | 221 / 232 ms | total 1399 / 1335 MB | total 68.6 / 67.4% | no / no |
| Mac devices | 332 / 332 ms | total 1703 / 1702 MB | total 80.3 / 74.9% | yes / yes |

Each cell is set 1 / set 2. The gate's "before" value is the median of the two set medians, and an "after" set passes a metric at 50% of it or less.

| Target / fixture | Open to ready target | Memory target | CPU target |
| --- | --- | --- | --- |
| Web 30-track | ≤ 277 ms | ≤ 328 MB | ≤ 30.1% |
| Web devices | ≤ 352 ms | ≤ 371 MB | ≤ 37.3% |
| Mac 30-track | ≤ 113 ms | ≤ 684 MB | ≤ 34.0% |
| Mac devices | ≤ 166 ms | ≤ 851 MB | ≤ 38.8% |

Native gates (deadline misses, rejected blocks, worklet faults) were 0 in every Mac run.

## Findings

- **First opens are slower than repeat opens on the web.** The first open of a project in a launch takes about 85 ms (30-track) to 105 ms (devices) longer than the next two. First opens are very stable: each set of five spans about 1%. Repeat opens are reported as `openToReadyRepeatMs` and are not gated.
- **Mac 30-track opens at two speeds.** Most opens are ready in 220-235 ms, and about one in five in 126-150 ms. Every one of those commits holds all 31 tracks, so the fast opens are real app behavior, not a partial commit taken for ready. With five samples per set, two fast opens push the interquartile range past 15%, which is why set 1 is invalid. Set 2 is tight (four of five within 1%) but kept one run above the foreign-CPU limit after its retries. The owner accepted this baseline with the finding documented.
- **Web renderer memory varies by launch.** On 30-track, single launches ranged 614-702 MB, so the set medians differ by 12% with three playback runs per set.

## What is stored

`before-1/` and `before-2/` each hold `summary-web.json`, `summary-mac.json`, and every run file (`timing-*`, `window-*`, `heap-*`, and `discarded-*` with the reason), so every number above can be traced to its runs.
