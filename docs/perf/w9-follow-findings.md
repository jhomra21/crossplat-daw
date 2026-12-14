# W9 B: Follow while playing, measured

30-track fixture, Helium, DPR 2, 1440x900 window, Follow on, 60 s of playback. Method as in `w9-web-playback-memory.md`.

## What Follow actually does

- The page turns about **0.13 times a second** (8 turns in 60 s, one every ~7.4 s) at the fixture's default zoom. The earlier assumption of many turns a second does not hold.
- One turn costs 13 waveform tile requests (all cache misses), about 37 waveform raster calls, a canvas resize on about every other turn, and 0 created or removed canvases (DOM canvas count stays 13). Paint and GPU cost per turn is close to steady state. There is no CPU burst.
- Follow on vs off (single runs): renderer footprint about +50 MB, GPU process +80-120 MB, renderer CPU the same (35-40% vs 39%).
- Memory-infra deltas, Follow on vs off (renderer): `array_buffer` 133 vs 85 MB, `cc/tile_memory` 196 vs 165 MB (196 in every on-run, so it looks capped). A forced GC does not close the gap, so it is live memory.
- Most of the jump is already there at 10 s (one turn): it is a plateau reached at the first turn, not growth per turn.

## Fixes tried, none moved the numbers

3 runs each, base vs fix, median over 30-60 s:

| metric | base | fix |
| --- | --- | --- |
| renderer footprint (MB) | 424.3 | 430.7 |
| array_buffer (MB) | 119.5 | 122.6 |
| tile memory (MB) | 195.9 | 195.9 |
| GPU process (MB) | ~565 | ~574 |
| renderer CPU (%) | 40.0 | 37.9 |
| GPU CPU (%) | 5.3 | 5.1 |
| turns in 60 s | 8 | 8 |

"Fix" removed the scheduler's `cloneData` copies and made `drawWaveformSignal` smooth without typed arrays. Run-to-run noise (array_buffer 115-133 MB, footprint +-15-60 MB) is larger than any difference, so the changes were not shipped.

Also tried with no effect: playhead as `transform` instead of `left`, hiding the canvases, `willReadFrequently` / `desynchronized` canvas contexts, memoizing the visible generation in `useClipWaveformViewModel`. Skipping `drawWaveform` entirely cut array_buffer by about 28 MB but left tile memory and GPU unchanged.

## What ships

- Counter `timeline.follow-page-turns` in `useTimelineFollow`.
- `follow-page-turns.browser.test.ts`: Follow failure modes in Helium (turn when the playhead leaves, landing near the left edge, no blank waveforms after a turn, no turn while paused or after pause, zoom during play, Follow toggled off and on) and a per-turn work budget (at most one tile request set and three rasters per clip, one resize per clip, 0 canvases created).

The remaining Follow cost (about 50 MB of array buffers, tile memory and GPU) is a one-time plateau at the first turn. Its cause is not isolated.
