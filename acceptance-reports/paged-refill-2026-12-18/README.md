# Paged refill main-thread stall (web, 2026-12-18)

Scenario: `portable-browser` backend, fixture `30-track-v2`, project open, Play, 6 s settle, then a 20 s CDP trace (Helium, headed, 1440x900, 120 Hz display). Harness: `scripts/measure.ts` and `scripts/analyze.ts` (copies of the redraw-rates scripts, pointed at this checkout). Each run is a fresh browser process and a fresh production server. One run per row, load average 2.0 to 3.0 at start. Tracing and the v8 profiler inflate absolute times.

## Cause

`requiredPagedPagePlan` built an array of `"<assetId>:<page>"` strings per source and added each to a `Set`, only so callers could read `.size`. `fitPagedWindow` calls it three times per candidate window in `leavesRoomForNextWindow` (own window, a window twice as long, and its continuation), and a 30 s horizon on 30 tracks spans thousands of pages per call. CPU profile of the unminified build (`before-unmin`): `requiredPagedPagePlan` self time 8.17 ms/s of 10.93 ms/s under `fitPagedWindow`, so about 75% of every refill. It is not decode, buffer copying or a postMessage: those are under 1 ms/s in the same trace. The remaining refill cost is the schedule compile (`preparedSession`, about 2.8 ms/s).

## Fix

`requiredPagedPagePlan` now returns `pageCount` (the union of per-asset page runs, merged after sorting, so O(sources log sources)) and `pageKeys()`, built on demand. Only recording (which unions the keys with held preparations) and `preparePagedSources` (which unions them with pinned keys, for the new sources only) call `pageKeys()`. Test: `a page plan counts the pages of overlapping sources without visiting each page` (fails before: 193 ms for four sources and no `pageCount`; passes after: 0.07 ms).

## Before and after

Long tasks above 16 ms after the tracing-start artefact at t = 0 (one per refill, every 4.7 s):

| Build | Refill long tasks (ms) | Sum / 20 s | Main busy ms/s (all) | Main busy ms/s without long tasks |
| --- | --- | --- | --- | --- |
| production, before (`before-min`) | 65.7, 57.8, 53.5, 46.4 | 11.2 ms/s | 50.2 | 30.3 |
| production, after (`after-min`) | 18.7, 16.0, 16.2 (4th under 16) | 2.5 ms/s | 42.6 | 30.5 |
| unminified, before (`before-unmin`) | 66.0, 60.2, 56.1, 48.3 | 11.5 ms/s | 55.8 | 32.9 |
| unminified, after (`after-unmin`) | 19.5, 16.4, 16.1, 16.5 | 3.4 ms/s | 45.3 | 30.5 |

A refill task drops from 46 to 66 ms (about 6 to 8 dropped frames at 120 Hz) to 16 to 19 ms (about 2). Steady main-thread time is unchanged, as it should be. The earlier report saw 85 to 90 ms tasks, probably on a busier machine; the ratio is what carries over. What remains of a refill is the schedule compile (`compileWindow` / `preparedSession`, about 2.8 ms/s in `after-unmin`).

Files: `traces/{before,after}-{min,unmin}.{summary,info}.json` and `.png` are committed. The four raw traces (`.trace.json.gz`, 35 MB together, loadable in Perfetto or DevTools) are not committed because of their size; they stay in `acceptance-reports/paged-refill-2026-12-18/traces/` of the measuring checkout (`~/.t3/worktrees/daw-browser-convex/t3-cbfdd115-a3b57436413bc806`).
