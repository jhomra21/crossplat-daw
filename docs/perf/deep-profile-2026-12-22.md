# Deep Chrome profile, master vs release-fixes (2026-12-22)

Builds: master `ccec02020`, release-fixes `d1bc213ab`. Helium over CDP, 30-track fixture, macOS, 120 Hz display, dpr 2, 12 CPUs. Tracing and CPU profiling ran in runs separate from the before/after figures (they slow the app, so dropped-frame shares here are higher than in the phase 1 report). CPU/trace runs used unminified + sourcemap builds of both commits so names resolve to file:line; load and network numbers used the minified builds.

Raw artifacts (not in git): `/Users/juan/.factory/tmp/daw-perf-2026-12-22/<build>/<interaction>/` with `trace.json.gz` (gunzip, then load in DevTools Performance), `profile.cpuprofile`, `trace-analysis.json`, `cpu-analysis.json`, `render.json`; `<build>/load.json`; `<build>/_memory/` (four `.heapsnapshot` files a to d, allocation sampling, memory-summary.json). Tooling: `tools/performance/interactions/deep/`.

## Verdict

- release-fixes is **not slower overall** than master. Interactions are identical within noise (under 3 percent) except the rows below.
- Worse on release-fixes: drag-across (clip dragged across lanes) main thread busy 1378 vs 1124 ms paused (+20 percent) and 1188 vs 1016 ms playing (+17 percent); the extra time is in the track sidebar recompute path (`get sidebar`, settled-query), about +70 to +80 ms of roughly 260 to 330 ms. Bundle +0.16 MB (+4 percent) over the wire.
- No measurable memory difference between builds (within about 2 percent).
- Almost every cost below exists on **both** builds and predates release-fixes.

## Ranked causes (measured cost)

| # | Cause | Measured cost | file:line | master / release-fixes | Suggested fix |
|---|---|---|---|---|---|
| 1 | Waveform backing-pixel aggregation recomputed on every zoom/scroll/scrub frame, allocating fresh arrays | zoom-paused: 1566 / 1602 ms self of about 3.2 s main busy (about 50 percent); scroll-v-paused 567 / 591 ms (about 52 percent); scrub-playing 831 / 843 ms; scroll-h-playing 382 / 371 ms. Allocation sampling: 8.6 GB of the 10 GB sampled in a 3 s zoom came from this function | `aggregateWaveformDataToBackingPixels` src/lib/retained-waveform.ts:107, via `projectRetainedWaveformData` :308, memo in src/hooks/useClipWaveformViewModel.ts:360 | both, same cost | Cache aggregated result per clip and zoom tier (not per scroll offset), reuse typed arrays, skip reprojection when only scroll changes |
| 2 | Waveform canvas redraw per frame | zoom-paused: `drawWaveform` about 459 ms (normalizeWaveformChannel :177 265 to 276 ms, smoothDenseAnchors :124 183 to 212 ms); about 88 to 95k canvas draw calls, 28 canvases per drawn frame; scrub-playing sample-detail draw 472 ms | src/components/timeline/ClipComponent.tsx:386 (rAF :595), packages/waveforms/src/draw-waveform-signal.ts:249, SampleDetailWaveform.tsx:265/363 | both | Cache normalized/smoothed channel per zoom tier, draw only visible clips, coalesce redraws |
| 3 | Clip drag: long tasks and 54 to 62 percent dropped frames | drag-along: 11 long tasks, 863 / 900 ms total (worst 110 to 117 ms EvaluateScript then about 80 ms input handling); script 7.3 / 8.0 ms per frame; input to present p95 86 / 93 ms | see 3a to 3c | both | see below |
| 3a | Track sidebar props getter and settled-query recomputed during drag | drag-along-paused 276 / 290 ms; drag-across-paused 249 / 319 ms; drag-across-playing 250 / 328 ms; `settled-query get data` 187 / 201 ms; `TrackSidebarRow` effect 94.5 / 121 ms (`browserVst3Reason` :150); 160 to 215 MB allocated per drag | `get sidebar` src/components/Timeline.tsx:3029 (master) / :3188 (rf), via timeline-workspace.tsx:810/816; src/lib/settled-query.ts:15; src/components/timeline/TrackSidebarRow.tsx:358/150 | both; **heavier on release-fixes by +70 to +80 ms in drag-across** (also `get isPending` of solid-query 83 ms appears only in rf drag-along) | Make sidebar props stable (build once, not a getter that re-reads query state per frame); hoist `browserVst3Reason`; do not read settled queries inside drag-time effects |
| 3b | Decode/copy of audio during drag | about 90 to 100 ms self in mediabunny decode/copyTo in drag-along (both) | mediabunny (line numbers differ, 1.55.1 vs 1.66.8) | both | Do not decode during drag; reuse waveform data |
| 3c | Repeated manifest fetch per drag | 11 (drag-along) and 6 to 8 (drag-across) GET `audio-core/daw-audio-core.manifest.json` per run | URL resolved in packages/audio-engine/src/worklet-manifest.ts:42/82; **caller not traced** | both | Fetch once and cache |
| 4 | Track-sidebar / scroll sync forces layout | scroll-h-playing: 124 forced layouts, 48.9 ms (UpdateLayoutTree 31.9 + Layout 16.6) from `handleTimelineScroll`; scroll-v: 204 to 253 forced layouts, 28.6 ms from `mirrorScrollTop` and `updateScrollLeft` | src/lib/timeline-vertical-scroll-sync.ts:31/36/41/44; src/hooks/useTimelineViewport.ts:141 | both | Write scrollTop in rAF without reading layout in the same task |
| 5 | Zoom wheel flush forces layout | zoom: 22 to 48 forced layouts (2 to 4 ms); input to present p95 284 to 302 ms paused, 117 / 230 ms playing | src/hooks/useTimelineViewport.ts:259/267 (`flushWheel`) | both | Read geometry before writes, cache rect |
| 6 | Scrub allocations | scrub-paused 2 GB sampled over run: `requiredPagedPagePlan` portable-paged-sources.ts:104 about 160 MB, graph-contract.ts:626/628 about 160 MB, `createPortableGraphSnapshot` about 135 MB, `projectClip` portable-clip-projector.ts:97 about 120 MB | listed | both | Avoid rebuilding graph snapshot per pointermove |
| 7 | GPU/canvas memory | GPU process footprint 259 to 501 MB; GPU allocator 517 to 637 MB; 30 to 48 compositor layers, estimated layer memory 378 to 522 MB at dpr 2 | many canvases per clip | both | Fewer/shared canvases, release offscreen layers |
| 8 | Memory not returned after closing project | Process tree footprint 713 MB open+idle, 953 / 947 MB after close; JS heap 37 MB to 46 MB after 10 repeats then 35 MB after close; closures +3.5 MB (+129k objects) via PromiseReaction / scope chains; `WasmNativeModule` +0.68 MB retained | heap snapshots a to d | both | Release engine/wasm module and GPU canvases on project close |
| 9 | First-gesture audio priming | 110 to 170 ms one-time (`fitPortableStartupHorizon` portable-paged-sources.ts:221, `AudioContext` about 57 ms) | src/hooks/useTimelinePlayback.ts:2097-2107; portable-playback-start.ts:40 | both | Prepare on load idle, not first pointer-down |
| 10 | Unused JS on load | master 4122 KB total, 2930 KB unused (71 percent); rf 4279 / 3072 KB (72 percent); routes chunk about 73 percent unused, src chunk 92 to 93 percent unused; 108 requests, 4.16 / 4.32 MB | build output | rf +4 percent size | Code-split editor-only code |

Measured vs inferred: every number in the table is measured. The "suggested fix" column is inference from the profile, not tested. Cause 3c's caller and the reason for `get sidebar` re-evaluation per frame are not traced to a root edit. The source diff of TrackSidebarRow.tsx / timeline-workspace.tsx between the builds is only +15 lines (a "Duplicate track" menu item and `timeCommands` / `onDuplicateTrack` props), so the +70 to +80 ms in rf drag-across is not explained by those lines alone; Timeline.tsx has many merged branches and I did not bisect them.

## Trace per interaction (dropped frames, thread time, per-frame breakdown, long tasks, forced layouts, latency)

Windows are about 3 to 5 s of gesture. Numbers include trace and CPU-profiler overhead. "Dropped" counts frames the compositor did not present; in the pilot the cause was compositor-side, not main-thread-blocked (`droppedByMainThread` 0). Scrub-paused window length in the analysis json is inflated (about 31 s), so per-window ms for that row are not comparable with other rows.

### master
| Interaction | frames presented / dropped (share) | main thread busy ms | compositor ms | GPU main ms | audio worklet ms | script ms/frame | style+layout+paint+composite ms/frame | GC ms/frame | long tasks >50 ms (total ms) | forced layouts | input to present p50 / p95 ms |
|---|---|---|---|---|---|---|---|---|---|---|---|
| scrub-paused | 401 / 46 (0.10) | 2124 | 103 | 121 | 765 | 3 | 0.41 | 0.04 | 1 (234) | 1 | 7.6 / 33.7 |
| scrub-playing | 413 / 95 (0.19) | 2669 | 105 | 155 | 531 | 4.09 | 0.34 | 0.17 | 1 (120) | 2 | 14.9 / 54.7 |
| zoom-paused | 440 / 160 (0.27) | 3244 | 169 | 590 | 815 | 4.04 | 0.30 | 0.12 | 1 (102) | 22 | 101.3 / 302.1 |
| zoom-playing | 503 / 129 (0.20) | 3225 | 184 | 655 | 1026 | 3.66 | 0.29 | 0.13 | 1 (118) | 48 | 47.5 / 117.5 |
| scroll-h-paused | 364 / 13 (0.03) | 958 | 91 | 207 | 422 | 1.44 | 0.18 | 0.04 | 1 (128) | 72 | 27.2 / 78.6 |
| scroll-h-playing | 390 / 6 (0.01) | 1405 | 116 | 280 | 500 | 2.03 | 0.24 | 0.09 | 1 (118) | 122 | 32.5 / 75.7 |
| scroll-v-paused | 283 / 74 (0.21) | 1440 | 111 | 194 | 436 | 2.94 | 0.29 | 0.07 | 1 (121) | 253 | 44.7 / 74.1 |
| scroll-v-playing | 217 / 79 (0.27) | 1238 | 100 | 159 | 489 | 2.93 | 0.32 | 0.07 | 1 (126) | 207 | 43.7 / 86.6 |
| drag-along-paused | 64 / 90 (0.58) | 1621 | 42 | 69 | 417 | 7.28 | 0.38 | 0.19 | 11 (863) | 2 | 10.4 / 86.3 |
| drag-along-playing | 79 / 91 (0.54) | 1355 | 48 | 67 | 414 | 5.28 | 0.36 | 0.16 | 11 (881) | 11 | 10.6 / 82.9 |
| drag-across-paused | 37 / 59 (0.61) | 1124 | 50 | 47 | 610 | 8.01 | 0.75 | 0.12 | 8 (626) | 22 | 7.2 / 62.4 |
| drag-across-playing | 63 / 56 (0.47) | 1016 | 60 | 69 | 644 | 5.2 | 0.69 | 0.1 | 8 (637) | 38 | 4.1 / 62.5 |
| play-press | 59 / 23 (0.28) | 415 | 26 | 28 | 266 | 2.72 | 0.43 | 0.08 | 1 (116) | 0 | 33.9 / 71.9 |
| playback-plain | 89 / 0 (0.00) | 345 | 53 | 60 | 769 | 0.6 | 0.65 | 0.01 | 1 (126) | 2 | n/a |

### release-fixes
| Interaction | frames presented / dropped (share) | main thread busy ms | compositor ms | GPU main ms | audio worklet ms | script ms/frame | style+layout+paint+composite ms/frame | GC ms/frame | long tasks >50 ms (total ms) | forced layouts | input to present p50 / p95 ms |
|---|---|---|---|---|---|---|---|---|---|---|---|
| scrub-paused | 379 / 48 (0.11) | 2187 | 105 | 120 | 779 | 3.22 | 0.41 | 0.05 | 1 (262) | 1 | 6.6 / 33.6 |
| scrub-playing | 386 / 124 (0.24) | 2651 | 101 | 146 | 546 | 4.18 | 0.32 | 0.12 | 1 (111) | 2 | 15.7 / 48.6 |
| zoom-paused | 429 / 162 (0.27) | 3230 | 169 | 603 | 841 | 4.13 | 0.30 | 0.11 | 1 (97) | 32 | 116.2 / 284.2 |
| zoom-playing | 467 / 148 (0.24) | 3280 | 186 | 622 | 1076 | 3.85 | 0.31 | 0.14 | 1 (108) | 35 | 52.7 / 229.7 |
| scroll-h-paused | 374 / 6 (0.02) | 953 | 97 | 232 | 443 | 1.24 | 0.18 | 0.08 | 1 (141) | 78 | 28.7 / 70.5 |
| scroll-h-playing | 357 / 15 (0.04) | 1417 | 116 | 305 | 520 | 2.12 | 0.26 | 0.1 | 1 (119) | 124 | 35.6 / 77.4 |
| scroll-v-paused | 205 / 69 (0.25) | 1129 | 88 | 143 | 424 | 2.95 | 0.30 | 0.07 | 1 (117) | 204 | 39.4 / 69.7 |
| scroll-v-playing | 204 / 74 (0.27) | 1167 | 97 | 147 | 494 | 2.99 | 0.31 | 0.08 | 1 (108) | 190 | 43 / 102.1 |
| drag-along-paused | 55 / 90 (0.62) | 1649 | 42 | 69 | 428 | 7.99 | 0.38 | 0.21 | 11 (900) | 4 | 13.6 / 93.5 |
| drag-along-playing | 71 / 91 (0.56) | 1314 | 44 | 62 | 443 | 5.45 | 0.33 | 0.12 | 11 (883) | 13 | 9.1 / 94.5 |
| drag-across-paused | 44 / 77 (0.64) | 1378 | 54 | 54 | 648 | 8.03 | 0.64 | 0.19 | 10 (762) | 22 | 6.9 / 65 |
| drag-across-playing | 84 / 71 (0.46) | 1188 | 66 | 75 | 690 | 4.91 | 0.57 | 0.09 | 10 (754) | 38 | 8 / 66.3 |
| play-press | 64 / 23 (0.26) | 405 | 26 | 29 | 271 | 2.52 | 0.39 | 0.09 | 1 (112) | 0 | 24.7 / 63.4 |
| playback-plain | 90 / 0 (0.00) | 365 | 54 | 57 | 844 | 0.71 | 0.68 | 0.01 | 1 (125) | 2 | n/a |

Reading: main thread (CrRendererMain) dominates (1 to 3.2 s per run), compositor and raster stay small (compositor 26 to 186 ms, GPU main 28 to 655 ms), and the audio worklet is busy 266 to 1076 ms. Style, layout, paint and composite are each below about 0.7 ms per frame in all interactions; scripting (1.2 to 8 ms per frame) is what costs. Drag is the worst for dropped frames (46 to 64 percent) and long tasks (8 to 11 per run, 626 to 900 ms); zoom is next (20 to 27 percent) with the highest input latency.

## Rendering

### master
| Interaction | layout / style recalcs | script ms (Performance.getMetrics) | layers (max) / repainted layers / paint-count delta | canvas draw calls / frames with canvas draws / canvases per draw frame | DOM nodes / JS listeners | requests |
|---|---|---|---|---|---|---|
| scrub-paused | 277 / 587 | 193 | 31 (31) / 2 / 76 | 0 / 0 / 0 | 7854 / 2011 | 0 |
| scrub-playing | 261 / 494 | 1564 | 40 (40) / 3 / 83 | 67860 / 211 / 2 | 7927 / 2883 | 0 |
| zoom-paused | 214 / 214 | 2517 | 31 (34) / 6 / 804 | 87995 / 197 / 28.8 | 7845 / 2445 | 0 |
| zoom-playing | 230 / 290 | 2414 | 31 (42) / 9 / 943 | 122907 / 228 / 25.9 | 7865 / 5608 | 0 |
| scroll-h-paused | 44 / 44 | 527 | 37 (40) / 4 / 127 | 15492 / 36 / 28.4 | 7938 / 3883 | 0 |
| scroll-h-playing | 103 / 88 | 719 | 37 (40) / 5 / 279 | 53538 / 68 / 29.9 | 7950 / 1828 | 0 |
| scroll-v-paused | 104 / 247 | 756 | 35 (47) / 1 / 54 | 12370 / 47 / 30.3 | 8664 / 2929 | 0 |
| scroll-v-playing | 116 / 245 | 774 | 34 (46) / 2 / 63 | 12385 / 47 / 30.3 | 8719 / 4173 | 0 |
| drag-along-paused | 21 / 164 | 702 | 39 (40) / 8 / 41 | 8483 / 34 / 11.9 | 8151 / 2980 | 11 |
| drag-along-playing | 37 / 180 | 720 | 38 (39) / 8 / 57 | 8485 / 34 / 11.9 | 9908 / 10549 | 0 |
| drag-across-paused | 21 / 372 | 490 | 40 (40) / 8 / 29 | 3645 / 16 / 16.1 | 10414 / 7704 | 6 |
| drag-across-playing | 51 / 355 | 658 | 30 (39) / 8 / 53 | 5057 / 22 / 12.1 | 9065 / 4372 | 0 |
| play-press | 26 / 156 | 208 | 40 (43) / 4 / 45 | 5980 / 23 / 2 | 10418 / 16549 | 0 |
| playback-plain | 84 / 84 | 82 | 30 (30) / 2 / 35 | 0 / 0 / 0 | 9065 / 4418 | 0 |

### release-fixes
| Interaction | layout / style recalcs | script ms (Performance.getMetrics) | layers (max) / repainted layers / paint-count delta | canvas draw calls / frames with canvas draws / canvases per draw frame | DOM nodes / JS listeners | requests |
|---|---|---|---|---|---|---|
| scrub-paused | 270 / 565 | 234 | 31 (31) / 12 / 89 | 0 / 0 / 0 | 10645 / 6724 | 0 |
| scrub-playing | 251 / 447 | 1624 | 40 (40) / 3 / 84 | 65260 / 192 / 2 | 7998 / 3070 | 0 |
| zoom-paused | 203 / 203 | 2362 | 31 (35) / 6 / 768 | 94768 / 195 / 28.1 | 7952 / 8099 | 0 |
| zoom-playing | 236 / 375 | 2443 | 41 (42) / 9 / 929 | 126155 / 225 / 25.4 | 8030 / 3598 | 0 |
| scroll-h-paused | 42 / 42 | 485 | 37 (40) / 4 / 134 | 24434 / 36 / 29.2 | 8011 / 2245 | 0 |
| scroll-h-playing | 100 / 87 | 666 | 37 (40) / 5 / 287 | 61904 / 70 / 29.9 | 8227 / 8153 | 0 |
| scroll-v-paused | 100 / 250 | 776 | 35 (48) / 1 / 47 | 12171 / 46 / 30.2 | 8787 / 4596 | 0 |
| scroll-v-playing | 127 / 241 | 857 | 34 (47) / 2 / 75 | 13931 / 53 / 29.7 | 8774 / 3363 | 0 |
| drag-along-paused | 21 / 157 | 760 | 39 (40) / 8 / 41 | 8467 / 33 / 12.3 | 8706 / 5406 | 11 |
| drag-along-playing | 36 / 180 | 734 | 38 (39) / 8 / 57 | 8483 / 34 / 11.9 | 9963 / 9726 | 0 |
| drag-across-paused | 28 / 342 | 799 | 40 (40) / 8 / 33 | 4164 / 18 / 17.9 | 7997 / 1415 | 8 |
| drag-across-playing | 56 / 344 | 760 | 30 (39) / 8 / 54 | 5576 / 23 / 14.4 | 12606 / 15338 | 0 |
| play-press | 27 / 155 | 214 | 40 (43) / 4 / 49 | 6240 / 24 / 2 | 8001 / 10628 | 0 |
| playback-plain | 85 / 85 | 84 | 30 (30) / 2 / 35 | 0 / 0 / 0 | 12606 / 15362 | 0 |

Notes: layers 30 to 48 (31 at idle, up to 48 during vertical scroll). DOM node and listener counts come from Memory.getDOMCounters and fluctuate with uncollected objects, so treat them as order of magnitude. Style recalcs per gesture: zoom about 205, scroll-v about 250, drag-across 340 to 370, scrub 450 to 590. Pixel paint areas were not captured.

## Memory (master / release-fixes), forced GC before each snapshot

| Stage | Process-tree footprint MB | JS heap after GC MB | Snapshot total MB | DOM nodes (counter) |
|---|---|---|---|---|
| a open + idle | 713 / 714 | 37.2 / 37.6 | 67.9 / 68.9 | 7.3k |
| b after playback | 1145 / 1130 | 40.5 / 40.8 | 76.2 / 77.0 | 7.4k |
| c after 10 repeats | 1368 / 1366 | 46.2 / 47.1 | 74.5 / 76.1 | 4.2k |
| d after closing project | 953 / 947 | 34.6 / 35.1 | 53.5 / 54.7 | 1.9k |

- Growth a to c: +6.6 / +7.2 MB snapshot; closures +3.5 MB (+129k / +134k objects) retained through promise reactions and scope chains (`system / Context / scope`, count about 9.8k / 10.1k); `WasmNativeModule` +0.68 MB retained by Promise to artifact to Module. ArrayBuffers 9.2 to 13.5 MB after playback (+64 buffers), 8.1 MB after repeats, 0.6 MB after close. Detached DOM nodes stay small (275 to 575, about 0.08 MB). jsEventListeners about 1000 to 1400 during use, 124 to 127 after close.
- Playback a to b: +430 MB footprint (renderer +70, GPU +220, a new utility process about 71 MB, browser +14 to 17). Whether the utility process is audio is inferred.
- Renderer footprint 264 / 268 (a), 333 / 320 (b), 440 / 443 (c), 336 / 333 (d). At c: V8 51.6 / 52.8 MB, blink_gc 45 / 46, malloc 248 / 247, canvas 48, cc 106 / 103.
- GPU process footprint 259 / 260 (a), 478 / 477 (b), 501 / 502 (c), 193 / 195 (d); GPU allocator 517 (a), 588 (b), 637 / 612 (c), 423 / 427 MB (d); angle 227 to 276, shared images 224 to 265, IOSurface 225 to 265, viz buffer queue 59 MB.
- After close about 240 MB footprint above open-idle remains (renderer 333 MB, GPU 195 MB). Whether that is a leak or allocator/cache retention was not determined; the 10-repeat run is single, with no spread.
- Allocation sampling (sampled bytes, not live): playback 520 to 535 MB (top `read` signals core.js:947 69 MB, `pullFamily` store.js:1446 65 MB, Timeline.tsx:2688/2845 56 MB); drag-along 0.83 GB; zoom 10 GB (cause 1).

## Network and load (minified builds, local only)

- Cold load, both builds: 108 requests (98 scripts). Wire / decoded: master 4.16 / 4.15 MB, release-fixes 4.32 / 4.30 MB. Routes chunk 1685 to 1728 KB; the src chunk 647 to 753 KB.
- 0 cache hits, 0 service-worker hits. The service worker was not exercised.
- FCP / LCP 160 / 168 ms; editor interactive about 1.84 to 1.87 s on both.
- JS coverage: CSS 0 unused; JS numbers in cause 10.
- **Local-only caveat:** the fixture build cannot reach the Convex backend or auth. `/api/convex-auth/token` is fetched twice and fails/aborts, and `/api/default-samples` aborted on master cold. Those request counts, timings and sizes do not represent production.
- During interaction: no requests during scrub, zoom, scroll or plain playback. Drag makes the manifest fetches in cause 3c. Waterfall and blocking detail is in each build's `load.json`.

## What this cannot see

- One machine, 120 Hz display; Windows not run. Tracing and the CPU profiler inflate drops and script time. Deep runs are single per build (no spread), so differences under about 3 percent are noise. Heap/infra figures are single snapshots.
- Clip drag only through the title bar; the drag-across gesture goes to another lane and back. On master a clip dropped onto a clip in another lane disappears from the DOM (30 vs 31 clips), release-fixes keeps it, so drag-across work is not strictly identical between builds.
- Convex, auth, network and service worker not exercised. Compositor-side drop causes were checked in a pilot only.
- No product code was changed.
