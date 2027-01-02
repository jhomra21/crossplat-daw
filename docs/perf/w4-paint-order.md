# W4: keep clip overlays from forcing a compositor layer per waveform

> Measured when each clip had its own canvas. Clips now share one canvas: see [`timeline-drawing.md`](timeline-drawing.md).

Follows `docs/perf/w4-findings.md` candidate 2. Each clip waveform `<canvas>` is a composited layer, and anything painted after it that overlaps it gets an "Overlap" layer of its own (1632x340 to 1632x380 on web, one per clip, plus squashed ones up to 1632x4220). This change removes those layers for every clip that is idle: no hover, no selection, no fade.

## A0: `willReadFrequently: true` on both `getContext("2d")` calls

Throwaway build, web, 30-track, driver `--settle 10 --no-probes`: Canvas 9, Overlap 20 (1632x380 per clip), the same counts as master. The option does not remove the canvas layer or the overlap layers on macOS. Not shipped; Mac was not run, since the web layers did not change.

## A1: the change

* `ClipComponent.tsx`: the canvas starts below the opaque title bar (`top: 20px`, height `LANE_HEIGHT - 1 - 20`) and the context is translated by `-20` css px, so every waveform, grid and pad pixel is drawn where it was. The title bar no longer paints over the canvas.
* `ClipFadeOverlay.tsx`: the fade shade SVG renders only while the clip has a fade (an SVG with empty paths still painted over the canvas). The hover handles (transparent, `opacity-0` until hover, but still painted) mount only while the clip is hovered or selected (`revealed`), or while a handle is dragged. Selected clips mount them so the keyboard can tab to the handles.
* Resize handles and the overlap border paint nothing at rest, so they needed no change.
* Test support: `layerTree` moved to `tools/performance/profile/layer-tree.ts` (the driver imports it); `memory-infra.ts` gets `--no-probes`.

Still gets an overlap layer: a clip that has a fade (the shade must paint above the waveform), a hovered clip, a selected clip. Drawing the fade shade into the canvas would remove the first case; that is a larger change and was not made.

## Tests

* New `tools/performance/clip-paint-order.browser.test.ts`: plays the 30-track fixture and asserts no Overlap layer is as wide as a clip canvas and 1 to 3 canvases tall. Fails on master (many 1632x340/380 layers), passes on the branch.
* `clip-appearance.browser.test.ts` gains `fade-handles-mount-on-hover`, `fade-handle-drag-commits` and `fade-handles-unmount-after-hover` (hover, real pointer sequence on the fade-in-end handle, commit, leave). On master the drag result passes and the two mount results fail, as intended.
* Existing, all passing on the branch: ClipFadeOverlay and ClipComponent unit tests, clip-appearance, clip-body-selection (title bar move, body select), timeline-rename, follow-page-turns, vertical-scroll-waveforms, waveform-retained-budget, useClipResize, pointer-gesture-ownership.

## Visual check

`before/` (master source) and `after/` are the `CLIP_APPEARANCE_SHOTS` close-ups of each gallery clip (title bar, waveform, fades, pads, selection, muted, narrow, MIDI) plus `gallery.png`. 14 of 20 are byte-identical. The other 6 (color-red, gallery, midi-one-note, muted-audio, narrow-2, pad-both) differ in 26 to 584 pixels, all inside the clip name text in the title bar, by at most 1 of 255 in one channel (the title text now rasterises in a different layer). Waveforms, fades and selection are identical.

## Measurements

Production build, 30-track fixture, Helium 1440x900 (web) and the packaged app (Mac), master `0d7ba34a0` against the branch. Master and branch runs alternate. "Load" is the 1-minute load average when the run started; other sessions' simulator jobs kept it above the 2.5 gate on web, so the web runs are not gate-quality.

### Layers and tiles (memory-infra, no GC dump; medians of 3 runs)

| | Web master | Web branch | Mac master | Mac branch |
| --- | ---: | ---: | ---: | ---: |
| composited layers | 35 | 26 | 45 | 31 |
| Overlap layers | 20 | 11 | 25 | 11 |
| Canvas layers | 9 | 9 | 14 | 14 |
| `cc/tile_memory` MB | 263.9 | 198.4 | 350.8 | 236.9 |
| of which named layers MB | 251.4 | 188.7 | 346.4 | 232.5 |
| renderer `canvas` allocator MB | 34.3 | 25.2 | 66.8 | 51.1 |
| GPU process footprint MB | 549 | 485 | 573 | 519 |
| renderer footprint MB | 659 | 560 | 328 | 334 |
| total footprint MB (single sample) | 1308 | 1146 | 1039 | 965 |
| load at start (runs 1/2/3) | 3.17 / 5.13 / 3.30 vs 2.96 / 3.30 / 2.36 | | 1.35 / 0.95 / 0.84 vs 0.79 / 1.16 / 1.07 | |

The 11 Overlap layers left are not clips: scroll containers, sticky ruler and headers, the playhead, the bottom panel. Renderer and total are single samples 30 s into playback and swing by up to 180 MB on web between identical runs (master 484 to 665); the tile, canvas and GPU rows repeat within 1 MB. Mac memory-infra: Play did not reach Pause in 4 of 8 branch attempts and 1 of 4 master attempts (the driver presses Play immediately after load; every contract run played), so the Mac rows use 3 successful runs each; I did not isolate the cause.

### Perf contract (`perf:measure:*`, `--fixture 30-track --runs 3`, `PERF_SMOKE=1`)

`PERF_SMOKE` skips the start-of-run load refusal, so these summaries are marked smoke and the gate would reject them. Median of the 3 window runs.

| | Web master | Web branch | Mac master | Mac branch |
| --- | ---: | ---: | ---: | ---: |
| footprint playing, total MB | 1107 | 1010 | 891 | 738 |
| GPU process MB | 521.5 | 464 | 504 | 413 |
| renderer MB | 380 | 326.5 | 267.5 | 215 |
| CPU, renderer + GPU % | 21.7 | 17.7 | 8.3 | 7.8 |
| 1-min load per window run | 3.85 / 3.14 / 2.24 | 3.17 / 3.52 / 4.26 | 1.70 / 0.92 / 1.03 | 1.19 / 1.13 / 1.46 |
| foreign CPU % per window run | 39 / 76 / 89 | 38 / 95 / 92 | 15 / 14 / 14 | 14 / 14 / 12 |

The Mac contract ran at low load (about 1) with 12 to 15% foreign CPU. Web ran at 2.2 to 4.3 with up to 95% foreign CPU, so treat the web footprint rows as indicative; the layer and tile rows above do not depend on load.

## Changed files pinned in `tools/certification/expectations.json`

None of the changed files is pinned by path or hash. `ClipComponent.tsx` and `ClipFadeOverlay.tsx` appear only in the recorded RC7 `git status` snapshot (lines 403 to 405), which is not a hash. Nothing was blessed.
