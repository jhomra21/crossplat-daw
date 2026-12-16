# W4 garbage: playback allocation and waveform overscan

First W4 memory change set (web). Follows `w4-findings.md`, candidate 1 (renderer garbage) and the vertical-overscan note.

## What changed

* **Waveform overscan** (`timeline-workspace.tsx`): tracks outside the viewport kept a waveform canvas up to 512 px away (about 5 lanes); now one lane (`LANE_HEIGHT`). Covered by `vertical-scroll-waveforms.browser.test.ts`: after each vertical scroll every on-screen clip has a drawn canvas and no more than one lane of extra canvases is mounted. It failed before the change (14 canvases for 9 visible clips at the top, 22 for 11 further down).
* **Waveform tile reads** (`select-waveform-window.ts` → `blobReadAhead: 'sparse'`): each tile request opens a new mediabunny `Input`. The default `network` prefetch profile reads at least 0.5 MiB per input, so a 4096-frame tile read about 1 MiB of a 30 s WAV. The tile read now uses the `fileSystem` profile (64 KiB padding). Paged playback does not opt in. Test: `media-pages-read-ahead.test.ts` (a new file; `media-pages.test.ts` is unchanged).
* **Page planes** (`wasm-audio-worklet-backend.ts`): `write-asset-page` transfers the plane buffers instead of structured-cloning them. Both page sources hand over planes that own their buffers and nobody reads them after the write (`readPortableWasmPages` builds fresh accumulators or `slice`s; the Stretch repository `read` yields `slice`s). A buffer shared by several planes is transferred once. Test: `wasm-audio-worklet-backend.page-transfer.test.ts`.
* **Allocation attribution** (`tools/performance/allocation-attribution.ts`, `playback-allocation.browser.test.ts`): a shim injected with `Page.addScriptToEvaluateOnNewDocument` counts `Float32Array`/`Uint8Array`/`ArrayBuffer` constructions, `slice()` copies, `Blob.arrayBuffer` reads per call site, and plane bytes posted per message type (cloned vs transferred). The test plays the 30-track fixture for 30 s with Follow on and prints the table; it fails above 6.5 MB/s total or if page planes are not transferred. Main isolate only; worker allocations are not seen. For function names run it against `bunx vite build --minify false --outDir <dir>` and set `ALLOCATION_DIST`. Run it alone: inside a larger `bun test` invocation it measured 3.81 MB/s on the same build as 5.57 MB/s alone.

## Typed-array allocation, 30-track, Follow on, 30 s (main isolate)

Total 7.13 MB/s on master (three runs, identical to 2 decimals), 5.57, 5.57 and 5.11 MB/s on the branch.
Waveform decode was 4.5 MB/s of master's 7.13: with the tile decode disabled (throwaway build) master measured 2.60 MB/s.

| Master (unminified build) | MB/s |
| --- | ---: |
| `Blob.arrayBuffer` mediabunny reads (async caller lost, waveform and playback) | 3.07 |
| `Blob.arrayBuffer` from `readPcm` (waveform tiles) | 1.07 |
| `ArrayBuffer` in `PcmAudioDecoderWrapper.decode` | 0.68 |
| `Float32Array` page planes (`media-pages.ts` decode) | 0.62 |
| `Float32Array.slice` in `cloneData` (waveform cache) | 0.54 |
| `Float32Array` waveform tile accumulators | 0.51 |
| `Float32Array` `readPortableWasmPages` accumulators | 0.36 |
| `write-asset-page`: 2.9 posts/s, 0.36 MB/s cloned, 0 transferred | |

| Branch | MB/s |
| --- | ---: |
| `Blob.arrayBuffer` mediabunny reads (async caller lost) | 2.56 |
| `ArrayBuffer` in `PcmAudioDecoderWrapper.decode` | 0.69 |
| `Float32Array` page planes | 0.63 |
| `Float32Array.slice` in `cloneData` | 0.38 |
| `Float32Array` `readPortableWasmPages` accumulators | 0.36 |
| `Float32Array` waveform tile accumulators | 0.35 |
| `Blob.arrayBuffer` from `readPcm` | 0.27 |
| `write-asset-page`: 2.9 posts/s, 0.36 MB/s, all 0.36 transferred | |

What is left: playback refill reads (1.6 MB/s of the Blob row, measured with the tile decode disabled), mediabunny's per-packet buffers, and the three waveform cache copies. None was touched here. Plane transfer saves only 0.36 MB/s of copies; the large win was the tile read-ahead.

## Footprint, web 30-track playing (`perf:measure:web --fixture 30-track --runs 3`, Helium, 30 s into playback, median of 6 samples per run)

| Run | Master renderer / GPU / total (MB) | 1 min load | Branch renderer / GPU / total (MB) | 1 min load |
| --- | --- | ---: | --- | ---: |
| 1 | 289 / 476 / 960.5 | 2.41 | 228 / 313 / 720.0 | 3.32 |
| 2 | 286.5 / 403.5 / 849.0 | 1.34 | 202 / 206 / 586.0 | 1.10 |
| 3 | 289.5 / 353.5 / 819.5 | 1.01 | 227.5 / 303 / 708.0 | 0.84 |
| **median** | **289 / 403.5 / 849.0** | | **227.5 / 303 / 708.0** | |

Renderer: 289 to 227.5 MB (-61 MB), consistent across runs. Renderer plus GPU CPU over the window: 8.4% to 6.4% of a core. GPU memory is noisy on both sides (the summary marks it invalid, IQR above 15%), so the GPU and total deltas (-100 and -141 MB) are not firm. The GPU change is not separated between the overscan change and the lower allocation. Run 1 of each side started above the 2.0 load limit of the harness gate once the run began (2.41 and 3.32); both runs are kept and shown. Foreign CPU was 24 to 42% of a core in every run.

`web-paged-playback.browser.test.ts` fails the same way on master and on this branch: the playhead stops at about 107 to 111 s of a 125 s run (the test needs more than 112.5 moving samples). It is not caused by this change and is not addressed here.
