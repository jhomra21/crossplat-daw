# W9: web playback memory attribution (investigation only)

Base: `origin/master` at `f82fa1d17`. No product code changed; the one local change used for an ablation is in [`w9-evidence/driver/paged-variant.diff`](w9-evidence/driver/paged-variant.diff) and was reverted. Raw output is in [`w9-evidence/`](w9-evidence/) (no heap snapshots).

## Summary

On the 30-track fixture the web renderer grows from about 255 MB (project open, paused, settled) to about 430 MB within 10 s of pressing Play (+175 MB). The JS heap barely moves. It has two owners, and together they cover the growth:

| # | Owner | MB (renderer) | Lives until |
|---|---|---:|---|
| A | **WASM engine memory** of the AudioWorklet (one 128 MiB-region of the fixed 256 MiB memory, 105 MB dirty) | **+105** | the audio context is torn down; Pause does not free it |
| B | **Rendering driven by Follow** (cc tile memory, shared memory and GPU transfer buffers, waveform array buffers) | **+60 to +75** while playing | released when playback stops (about -50 MB at Pause) |
| C | Main-thread `malloc` and `partition_alloc` that are released after open | -17 to -45 (offset) | |

A + B = about +170, which matches the +175 measured. The GPU process is separate and also grows (+150 to +300 MB while playing, back to baseline at Pause).

The whole-PCM install the W3 note flagged is real, but it is only 34.56 MB of owner A's 105 MB. The other ~70 MB of A is engine state that exists before any asset is registered and is not PCM.

## Method

- Production build from `origin/master` (`bun run build`), served with a copy of `withProductionBrowserServer` (same stubs for `/api/*` and `/sw.js`), driven by a throwaway CDP script (committed as evidence under `w9-evidence/driver/`, not product code). **Helium** (`/Applications/Helium.app`), its own `--user-data-dir`, window 1440x900, real Retina display (DPR 2), Helium stopped by PID after each run.
- Per run: import the fixture, reload, open the project, **settle 30 s paused** ("open"), press Play, sample the page renderer's `footprint -p` every 10 s for 60 s (series), and take full snapshots at open and at the end: `footprint`, `vmmap --summary`, `vmmap -v`, a detailed Chrome memory-infra dump (Tracing.requestMemoryDump), `Memory.getDOMCounters`, `Performance.getMetrics`, canvas inventory, LayerTree layer list.
- The AudioWorklet is **not** exposed as a CDP target (`Target.getTargets` lists only the page and an extension background page; `w9-evidence/runs/targets.json`), so `Runtime.getHeapUsage` on the worklet realm is not possible. Instead the served worklet scripts were patched locally (never committed) to count bytes at `registerAsset` and `writeAssetPage`, and to post `memory.buffer.byteLength` and counters over a private `MessageChannel` every 1 s. An optional scan (`--scan`) counts non-zero 16 KiB pages of the WASM memory; it reads untouched pages, so scan runs are used only for the scan numbers, never for footprint.
- The renderer is the process whose memory dump has the `canvas` allocator (the page's). A second renderer (about 95 MB) is Helium's own and is excluded.

## Evidence for each owner

### A. WASM engine memory: +105 MB, retained

- `vmmap -v` of the renderer: one `App-Specific Tag 16` region, `213c00000000-213c08000000` (128 MiB virtual), is **0 MB dirty at open and 105.0 MB dirty while playing** (`vm-whole-30.*.vmmap-v-dirty-regions.txt`). The two 16.5 MB regions next to it are the two planes of the decoded `AudioBuffer`; they are identical at open and playing, so the buffer is baseline, not growth.
- After Pause the renderer stays about +103 MB over open (255 to 358 MB; `pause-whole-30`), which is the same size. With Follow off it stays +77 MB after pausing (tracked allocators released about 45 MB in that run, see C).
- Worklet probe: `memory.buffer.byteLength = 268,435,456` (fixed, `native/audio-core/CMakeLists.txt:505` `-sINITIAL_MEMORY=268435456`), 1 asset, `registerAsset` called once.
- An **empty project** (1 starter track, no clips) plays with a flat renderer (series 170, 173, 168, 164, 167, 165 MB; `empty-play`), so the engine cost scales with the loaded project, not with starting the context.
- Non-zero WASM pages (scan, 16 KiB pages): **37.5 MiB before the first asset is registered, 83.2 MiB after** (last non-zero page at 130.5 MiB). The remaining ~22 MB of the 105 MB dirty region is zero-written pages.

Breakdown of the 105 MB (30-track fixture):

| Part | MB | How known |
|---|---:|---|
| Engine and graph state before any asset | ~37.5 non-zero | scan before `registerAsset` |
| Whole decoded PCM copied into WASM | **34.56** | counter: 1 `registerAsset` call, 2 planes x 17,280,000 B = 34,560,000 B |
| State created after the asset (graph prepare etc.) | ~11 | scan after minus before minus PCM |
| Zero-written pages | ~22 | dirty 105 minus non-zero 83 |

The whole-PCM path (`portable-playback-assets.ts:166` skips descriptors for assets with a buffer; `portable-paged-sources.ts:370-373` takes `planarPcm(source.buffer)`; `wasm-audio-worklet-backend.ts:308-310` posts `planes` with an empty transfer list) therefore copies the PCM **twice**: once by structured clone into the worklet realm (34.56 MB transient, outside any `footprint` counter I could read after the fact) and once into WASM (34.56 MB retained).

### B. Follow-driven rendering: +60 to +75 MB while playing

Page-renderer allocators, open to playing (memory-infra, `clean-30-r1`): `cc/tile_memory` 157.9 to 197.1 (+39.2), `shared_memory` 2.6 to 25.9 (+23.2), `gpu` 1.2 to 23.2 (+21.9, of which `transfer_buffer_memory` +17.9), `partition_alloc/array_buffer` +13 to +34 across runs (waveform tiles), `blink_gc` +5, `v8` +5. Canvases shrink 16.1 MB to 6.2 MB (13 canvases 1632x190 to 632x190), a decrease of 25 MB.

- **Pause releases it**: `pause-whole-30`: 438, 411, 428, 400 MB while playing, then 355 to 360 MB after the pause. `gpu` allocators drop back to their open values.
- **Follow off removes about 80 MB of the total**: Follow on +172 to +184 MB (3 runs); Follow off +102 to +106 MB (`whole-off-30`, `scroll-away-30-b`; two earlier Follow-off runs +111 and +99 did not verify the toggle and are listed as unverified).
- Source: `useTimelineFollow.ts:33-45` moves the view (`setVisibleStart`) each time the playhead leaves the visible range. The visible range is 816 CSS px wide at this fixture's zoom (the 90 s clips span the 200,000 px runway, `timeline-viewport-geometry.ts:40`), so a page turn happens many times per second. I did **not** count page turns; that is the follow-up that would pin the cheapest fix.
- Layer tree: 55 layers; the largest are a 400000x6704 non-drawing layer and a 1632x6704 drawing layer (`layers.json`). Layer pixels sum to 2.7 G px but only tiles in the viewport are rastered.

### C. Released after open (negative)

`malloc` 70 to 80 MB at open falls to 51 to 54 MB while playing (-17 to -29), `partition_alloc` -17 to -25 in the Follow-off runs. This is the decode and import transient being purged. It hides part of A and B in the net number, which is why the per-owner figures above exceed the net growth of the Follow-off runs.

### GPU process (not in the renderer number)

GPU process footprint goes 328 MB to 475 to 640 MB while playing and returns to 328 MB at Pause (`pause-whole-30` series 586, 585, 602, 538, 331). Allocators (`clean-30-r1`, GPU): `gpu` 651 to 788 MB, `gpu/angle` +59, `gpu/dawn` +42, `skia/gpu_resources` +38, `gpu/transfer_memory` +22, `shared_memory` +22. It tracks continuous compositing, so it follows B and is not an audio cost.

## Run table (page renderer `footprint -p`, MB; open = after 30 s paused settle)

| Run | open | t=10 s | t=30 to 60 s median | delta |
|---|---:|---:|---:|---:|
| Paused control (no Play), 60 s | 273 | n/a | 238 | -35 |
| 30-track, Follow on, r1 | 260 | 445 | 444 | +184 |
| 30-track, Follow on, r2 | 255 | 444 | 427 | +172 |
| 30-track, Follow on, r3 | 266 | 450 | 437 | +171 |
| 30-track, Follow off (verified), `whole-off-30` | 255 | 433 | 361 | +106 |
| 30-track, Follow off, view scrolled to max (verified), `scroll-away-30-b` | 262 | 435 | 364 | +102 |
| Devices fixture (33 tracks), Follow on | 265 | 416 | 459 | +194 |
| Empty project, Follow on | n/a | 170 | 165 | about 0 |
| Pause at 40 s, Follow on | 255 | 438 | 355 to 360 after pause | +103 retained |
| Pause at 40 s, Follow off | 260 | 436 | 336 to 343 after pause | +77 retained |
| Local paged variant, Follow on (stops at about 44 s, see below) | 254 | 433 | 337 | +83 |

Noise: `footprint -p` moves by up to 60 MB within seconds (purgeable tiles), and the open value varies by about 15 MB between launches. Treat differences under about 20 MB as noise. The Follow-on baseline was run three times; every other row once.

## Cheapest change per owner

| Owner | Change | Evidence for the saving | Expected saving |
|---|---|---|---|
| A1: PCM copy, 34.56 MB | Resolve descriptors for assets that also have a buffer, so the web engine installs paged sources (`portable-playback-assets.ts:166`). Needs the page refill the variant below lacked. | Local variant: dirty region 105.0 to 90.7 MB at t=30 s; non-zero pages 83.2 to 59.1 MiB at t=44 s; 34.56 MB structured-clone transient no longer created; pages written 16.8 MB (128 pages) instead of 34.56 MB. | **14 to 24 MB** retained, plus the 34.56 MB transient. A paged engine that keeps more pages resident saves less. |
| A1 (full): drop the decoded `AudioBuffer` too (W3 step 3/4) | After the paged path works, stop caching the buffer on the web | Two 16.5 MB regions at open, unchanged during play | **+33 MB** (baseline, not growth); not part of the +175 |
| A2: ~70 MB engine state for the 30-track graph | Not attributed yet. Instrument allocations in `native/audio-core` at graph prepare and compare against the 1-track and empty cases. | 37.5 MiB non-zero before any asset, ~11 after, ~22 zero-written; an empty project adds about 0 | Unknown until attributed. This is the largest unexplained owner. |
| B: Follow-driven tiles | Count page turns per second at this zoom, then avoid re-rastering on each turn (for example scroll by transform, or turn pages less often). Not tried. | Follow off removes about 80 MB; Pause releases about 50 MB | Up to about 75 MB renderer and about 150 to 300 MB GPU; unproven until the cause is isolated |
| C | none | | |

## Caveats and what was not done

- **The paged variant is not shippable.** With the one-line change (`if (!clips || !clip) continue`) the web engine wrote exactly 128 pages (16,777,216 B) in the first second and no more; the transport had stopped by the end of the 60 s window (`endProbe.playing = false`). Its footprint after the stop is therefore not a steady-state number, and the paged rows only support the WASM-region comparison taken at t=30 s (`vm-paged-30`), not a total.
- **Fixture hash.** The `30-track-v2.dawproject` I used (copied from the `perf-measure` worktree, 34,601,947 B) hashes to `45bc5a43...`, not the `18fe8a83...` in the checked-in `.sha256`; the generator also produces a different hash on this machine (zip nondeterminism), and the same file size. Counts (31 tracks, 31 clips) and playback matched.
- Not run: "meters hidden" (no UI toggle found in the time available); "one track" was replaced by the empty-project run; the worklet realm's JS heap could not be read (no CDP target), so the structured-clone copy's lifetime is inferred (`array_buffer` changes are noisy: +34, +25, -16 MB across runs).
- Machine load: the first two attempts ran at load average 24 to 43 (an iOS simulator from another session); later runs at about 6. The load average was not recorded per run. The Follow-on rows agree to within 13 MB.
- Single runs except the Follow-on baseline; a Follow-on run that included the WASM scan (`base-30`) was discarded for footprint because the scan reads about 170 MB of untouched pages.
- The numbers are for the fixture's default zoom; Follow's cost depends on how often the view page-turns, so it will be lower at a lower zoom.

## Files

- `w9-evidence/runs/<run>.json`: per snapshot, the page renderer's allocators, footprint, vmmap summary, GPU allocators, DOM counters, worklet counters, series, end probe, layer list.
- `w9-evidence/runs/vm-*.vmmap-v-dirty-regions.txt`: the dirty `App-Specific Tag` regions (the 105 MB WASM region).
- `w9-evidence/driver/`: the throwaway driver, analysis scripts, probes, run lists and the local paged variant diff.
