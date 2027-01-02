# W4 findings: compositor and canvas memory (measure only)

> Measured when each clip had its own canvas. Clips now share one canvas: see [`timeline-drawing.md`](timeline-drawing.md).

Source of the work: `docs/plans/perf-rewrite.md`, section "W4. Compositor and canvas memory". This change adds a measurement driver and raw evidence; it changes no product code.

Machine: M3 Pro, 18 GB, display backing scale 2. Web: Helium (headed, private profile, 1440x900 window), production build of master `f7f45a35e` (#356). Mac: the packaged app in `perf-measure` (built 2026-12-13, before #356, so slightly older than the web build). Fixtures: `30-track-v2` (31 tracks) and `30-track-devices-v1` (33 tracks, no VST3 added).

## How it was measured

`docs/perf/w4-evidence/driver/memory-infra.ts` reuses the contract harness (`launch`, `importFixture`, `readTreeFootprints`). For each run it:

1. imports the fixture, opens it, presses Play, **detaches DevTools** and waits 30 s;
2. reads `footprint` of every process (the "clean" numbers below, no probe attached);
3. attaches, then reads the canvases of the page (size, DPR, how much of each is visible), the composited layers (`LayerTree.layerTreeDidChange` plus `LayerTree.compositingReasons`) and the elements that could own a layer;
4. takes two Chromium memory-infra dumps (`Tracing.requestMemoryDump`, `detailed`): first without garbage collection, then with `deterministic: true`, which collects garbage before measuring;
5. runs page-only A/B probes (see "What did not work").

Command: `bun docs/perf/w4-evidence/driver/memory-infra.ts --target web|mac --fixture 30-track|devices --out <abs dir>`, with `AGENT_BROWSER_EXECUTABLE_PATH` and, for Mac, `PERF_MAC_APP` set. Raw JSON is under `docs/perf/w4-evidence/raw/run*/` (allocator rows below 1 MB are dropped to keep the files small).

Runs kept: web 30-track x3 (run1, run2, run6), web devices x1 (run1), Mac 30-track and devices x1 (run1), plus probe series in run4 (web and Mac) and run5 (web). Excluded: one web devices run (total 593 MB, 0 layers, canvases 300x150 with a 1 px CSS width: the page never laid out) and two Mac runs where Play never started. Load average was 1.96 to 2.74 at the start of each run (the 2.5 gate was missed by 0.24 on one validation run, run6, taken only to confirm the driver). One Mac sample per fixture means the Mac numbers are single observations.

Footprint totals here are 1276 to 1371 MB on web and 1241 to 1414 MB on Mac for a single sample 30 s into playback, above the contract medians (1073 and 1112 MB). Part of that is single-sample noise (the renderer swings by 100 MB depending on when garbage is collected, below). Use the shares, not the absolute totals.

## Where the memory is

Process footprint ("clean") against the sum of the allocator parts from the dump of the same run. The two views are not additive: `cc/tile_memory`, `canvas` and `blink_objects` are accounting views of memory that is held in the GPU process or inside another allocator, so they are excluded from the sums.

### Web, 30-track playing (run1; run2 and run6 within 15% on every GPU row)

| Process | Part | MB |
| --- | --- | ---: |
| **Renderer** (footprint 538; dump total 575) | `partition_alloc` | 290 |
| | `malloc` | 94 |
| | `v8` | 129 |
| | `blink_gc` | 47 |
| | sum of parts | 560 (-3% of dump total) |
| | of which collectable: dump with GC total is 247 | -328 |
| **GPU process** (footprint 549) | shared images (IOSurface): raster tiles and canvas resources (client 0x7) | 284 |
| | shared images: display buffers (3 x 19.8, `viz_buffer_queue`) | 59 |
| | shared images: client 0x1 | 28 |
| | `dawn` textures | 42 |
| | `skia` GPU resources | 38 |
| | `malloc` + `shared_memory` | 41 |
| | sum of parts | 492 (-10% of footprint) |
| | not attributed by memory-infra (`footprint -p`: IOSurface 293 + owned graphics 208 = 501 against 371 in shared images) | ~130 |
| Other (browser, 3 utility, 2 small renderers) | | 189 |

### Mac, 30-track playing (run1)

| Process | Part | MB |
| --- | --- | ---: |
| **Renderer** (footprint 324; dump total 307) | `partition_alloc` | 118 |
| | `malloc` | 73 |
| | `v8` | 108 |
| | `blink_gc` | 32 |
| | sum of parts | 331 (+8% of dump total) |
| | of which collectable: dump with GC total is 220 | -87 |
| **GPU process** (footprint 589; dump total 734) | shared images: raster tiles and canvas resources (client 0x5) | 436 |
| | shared images: display buffers (3 x 39.6, window 4112x2516) | 119 |
| | `dawn` + `skia` | 84 |
| | `malloc` + `shared_memory` | 43 |
| | sum of parts | 682 (-7% of dump total; +16% of the clean footprint, which was taken before DevTools attached) |
| `daw-audio-host-macos` | | 255 |
| Main + utility | | 73 |

The devices fixture is the same on the GPU side (586 MB, same rows within 2%). Its renderer is 366 MB (garbage floor 230) and its audio host 362 MB. Web devices: renderer 667, GPU 559.

Compositor rows that sit inside the GPU shared images (accounted in the renderer):

| Row | Web | Mac |
| --- | ---: | ---: |
| `cc/tile_memory` (two compositor providers on web: 168 + 69; one on Mac) | 237 | 344 |
| of which attributed to a named layer | 88 | 169 |
| of which unnamed pool resources (`resource_N`) | 149 (63%) | 175 (51%) |
| renderer `canvas` allocator (one resource provider per canvas) | 47 | 92 |
| canvas backing stores (width x height x 4, from the page) | 15.4 | 37.6 |

Named tile memory (sum over the whole project): clip layers headed by the title bar (`ClipComponent.tsx:846`, `absolute left-0 right-0 top-0 z-10 cursor-grab`) 26 MB web / 70 MB Mac; track header column (`timeline-workspace.tsx:550`, sticky) 16 / 38; document scrolling background 15 / 30; track lanes 9 / 14; bottom panel shell (`TimelineBottomPanelShell.tsx:37`, fixed, open and visible) 10 / 9.

## Canvas and layer counts

| | Web (1432x830, DPR 2) | Mac (2056x1258, DPR 2) |
| --- | ---: | ---: |
| canvases (all are clip waveforms, none from panels) | 13 of 31 clips | 18 of 31 clips |
| canvas size | 1632x190 (1.2 MB) | 2880x190 (2.2 MB) |
| canvases fully off screen (visible fraction 0) | 5 | 5 |
| composited layers | 43 | 53 |
| layer reasons | Overlap 24, Canvas 13, OverflowScrolling 4, RootScroller 1, Viewport 1 | same shape |
| layers with will-change, transform or animation reasons | 0 | 0 |
| running animations | 0 | 0 |

The 56 to 60 transformed meter elements (`origin-bottom bg-meter-safe`) do not own layers. Every visible clip gets a canvas layer (1632x190 on web) and an "Overlap" layer twice that height (1632x380). The likely cause is that the title bar, fade overlay and resize handles paint above the canvas; the driver does not confirm which elements are squashed into those layers. The clip canvases are already limited to the clips near the viewport (13 and 18 of 31).

## Candidates, ranked

Savings are MB of process footprint on Mac, then web. "Evidence" says what the number rests on; none of these was prototyped.

| # | Candidate | Expected saving | Evidence and confidence |
| --- | --- | --- | --- |
| 1 | **Renderer garbage that is not freed before the 30 s sample** (not a compositor change; belongs to W3, W7, W9) | Mac 90 to 135, web 300 to 380 | Forced GC drops the renderer from 538 to 247 (web, run1), 621 to 243 (run2), 324 to 220 and 366 to 230 (Mac). Rows that fall: `partition_alloc` 290 to 96, `v8` 129 to 45, `blink_gc` 47 to 22 (web). The footprint the contract measures includes this. Confidence high that it is collectable; unknown whether lowering the allocation rate or forcing collection is the right fix. |
| 2 | Shrink the tile working set (per-clip overlap layers first, then the tile pool) | Mac 60 to 180, web 20 to 90 | Tile memory is 344 MB on Mac, 237 on web; named layers explain 49% and 37%. The per-clip title-bar layers alone are 70 MB on Mac, 26 on web. In the probe series (below) tile memory on Mac fell from 346 to 166 MB with no change to the page, so the pool can hold about half of what is needed; the cause of that fall is not established. Confidence medium. |
| 3 | Visible-only clip canvases | Mac 20 to 25, web 10 to 15 | 5 of 13 (web) and 5 of 18 (Mac) canvases are fully off screen. The `canvas` allocator is 2.4 MB per canvas on web (3.5 for the first) and 4.5 on Mac, plus their layer tiles. The probe that hides them is unreliable (below), so this is an estimate from per-canvas cost. Not measured: zoomed in, where a canvas reaches the 2,000,000 px cap (8 MB) and 13 to 18 of them are visible; there the saving can be much larger. Confidence high for direction, low for size at other zooms. |
| 4 | Cap DPR at 2 | 0 here | `waveformCanvasSize` caps DPR at 3 (`src/lib/waveform-canvas.ts`); this machine runs at 2. Only a display at DPR 3 would gain (backing 2.25x of the DPR 2 size). Not measurable on this hardware. |
| 5 | Remove `will-change` and transition promotion | 0 | No layer in either target has a will-change, transform or animation reason (layer reasons above). W1 already removed it. |
| 6 | Free canvases of closed panels | 0 | All canvases on both fixtures are clip waveforms. The bottom panel is open and visible (10 MB of tiles on web, 9 on Mac); it has no canvas. A closed panel was not in either state measured. |
| 7 | Display buffers (`viz_buffer_queue`) | not a candidate | 59 MB web, 119 MB Mac: three buffers of the window size. Fixed by the window and the compositor. |

## Recommended first change

Take the per-clip overlap layer (candidate 2), together with visible-only canvases (candidate 3) in the same `ClipComponent.tsx` pass, as the first W4 change.

Why: they are the only compositor candidates with a measured, named cost (70 MB of tiles on Mac for the clip layers, 18 canvases of which 5 are off screen) that sit inside W4's scope and share one file. Start with a prototype that moves the title bar and fade overlay out of a clip-sized layer (for example by painting the title bar below the canvas layer, or giving it its own small layer) and read `cc/tile_memory` and the layer sizes with this driver.

Do not start with the DPR cap or will-change removal: the measurements show 0 MB.

Hand candidate 1 to the owners of W3, W7 and W9. It is larger than all compositor candidates combined on web, and it may explain why web footprint varies by 100 MB between samples.

## What did not work, and what is unknown

* **The A/B probes (hide off-screen canvases, hide all canvases, hide title bars, hide the bottom panel, DPR 1) did not give usable numbers.** Tile memory falls over the minute after DevTools attaches even when nothing changes: bracketed baselines on Mac read 346, 284, 272, 224, 166, 166 MB (run4), on web 237, 140, 49 (run4) and 239, 199, 161, 142 (run5). A probe cannot be read against a baseline that moves that much. The probe code and data are kept (`runProbes`, `probeResults` in run4 and run5) as the record of the drift, not as savings. A future A/B needs the change in the product build (two builds, same sequence), not a page-level probe.
* **Why tile memory falls is not established.** It may be the compositor trimming unused pool resources, or an effect of the attached tracing session. It matters: if the pool normally holds twice what is needed, the contract's 30 s sample overstates compositor cost, and a tile-budget change would be worth more than any layer change.
* **The web GPU process has about 130 MB of IOSurface memory that memory-infra does not attribute** (footprint categories 501 MB against 371 MB in shared images). On Mac the two agree within 2%.
* **Two compositor providers on web (168 and 69 MB) in one renderer, one on Mac.** Page has no iframes and one frame; the second provider is unexplained.
* **Only one fixture state was measured:** default zoom, bottom panel open, no panel canvases. Zoomed-in and long-clip states, where the 2,000,000 px canvas cap applies, need their own run.
* Mac numbers come from an app packaged two days before the web build.
