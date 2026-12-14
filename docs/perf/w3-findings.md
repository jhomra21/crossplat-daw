# W3 findings: renderer PCM and caches (step 1, investigation only)

Base: `origin/master` at `ff17a86e2`. No product code changed. Raw output is in [`w3-evidence/`](w3-evidence/).

## Summary

1. **The ~400 arrays (~50.6 MB) are not PCM pages and not the native page manager.** They are waveform interval data (`kind: "intervals"`, `encoding: "float32"`), held by the per-clip `retainedEntries` Map in `useClipWaveformViewModel` (and the current generation that shares the same objects). The cap is a count (32 entries per clip), not bytes. W3 step 2 as written ("release pages once the host has them mapped") targets the wrong cache.
2. **That data grows while the app plays.** Mac renderer, same project: 14.4 MB after open, 51.4 MB after about 45 s of playback with the playhead following. Web: 6.8 MB to 18.5 MB. There is no byte bound, so the growth stops only when a clip has 32 retained tiles.
3. **The ~33 MB decoded `AudioBuffer` is one buffer shared by all 30 clips**, held three ways: the clip buffer cache Map (`clip-buffer-cache.ts:48`), `RuntimeClip.buffer` on every resolved clip (`resolve-timeline-tracks.ts:185,515`), and closures that capture it (the PCM source descriptor built from the buffer). Dropping the cache alone frees nothing. The buffer is also the "media is loaded" signal in three places (see consumers).
4. **Web: the portable engine does not need the `AudioBuffer` once paged descriptors exist, and the buffer's presence currently selects the whole-PCM install path instead.** `portable-playback-assets.ts:166` skips descriptor resolution for any asset that has a buffer, and `registerGraphAsset` (`portable-paged-sources.ts:370`) then copies the whole buffer into the worklet. This is read from source; I did not measure the WASM-side copy (it is outside the page heap snapshot). Step 4 must confirm it first.

## Method

- Mac: packaged app built from this worktree (`cd packages/control-cli && bun run build`; `cd apps/desktop && VST3_SDK_PATH=... bun run package`), driven by `tools/performance/profile/profile-electron.ts --startup-runs 0 --profile-seconds 15`. Fixture `30-track-v2.dawproject`. Heap snapshots after `HeapProfiler.collectGarbage`, once after open and once after play (about 45 s in).
- Web: `bun run build`, then a throwaway CDP script (not committed) that serves `dist/client` with the repo's `withProductionBrowserServer`, launches **Helium** with its own `--user-data-dir` and debugging port, imports the same fixture, plays 20 s, forces GC, and takes the same snapshots, `footprint` and `vmmap`. Viewport 1440x900 at DPR 2. Helium was stopped by PID. The owner's Helium was never touched.
- Retainers: `analyze-heap.ts` (`INSPECT_BUFFERS=1`) for the owner chain of each `JSArrayBufferData`, plus a local extension that prints the dominator path with the property name on every edge, and the incoming edges of the `AudioBuffer`. The extension is not committed.
- Caveat: CDP was attached while `footprint` and the memory dumps were taken, so the process numbers below are for attribution. They are single runs and are not harness-contract numbers.

## 1. Mac renderer: top retained owners (playing, after GC)

Snapshot: reachable 124.97 MB, of which ArrayBuffer data is 84.41 MB (466 stores). Renderer process footprint 309 MB (262 MB after open); JS heap used 29.9 MB.

| # | Retained | Count | Retainer path (leaf first) | Source |
|---|---:|---:|---|---|
| 1 | **32.96 MB** | 1 AudioBuffer, 2 planes of 16.48 MB (4.32 M frames, 90 s stereo at 48 kHz) | `ArrayBuffer < Float32Array < AudioBuffer < Map<clipId, AudioBuffer> (30 keys) < Context`; also `buffer` property of the clip objects in `tracks[].clips[]` | `src/lib/clip-buffer-cache.ts:48`, `src/lib/resolve-timeline-tracks.ts:185,515`, `src/hooks/useClipBuffers.ts:270,305,333,352` |
| 2 | **38.48 MB** | 364 Float32Array in 18 Maps (about 2.03 MB each, 4 entries each, keys like `704512:1425408:16`) | `ArrayBuffer < Float32Array < channels:Array < data:{kind:"intervals"} < Object{data,sourceStartFrame,sourceEndFrame} < Map.table < Map < Context` | `src/hooks/useClipWaveformViewModel.ts:115` (`retainedEntries`), filled at `:302-315`, `retainWaveformData` at `src/lib/retained-waveform.ts:40` |
| 3 | **12.96 MB** | 74 Float32Array | same `data.channels` objects, but also reachable from the current generation, so the dominator is the GC root | `useClipWaveformViewModel.ts:334` (`setGeneration`) shares the objects of #2 |
| 4 | 2.0 MB | 128 entries | scheduler cache, `Map<JSON key, {data,bytes}>` (count cap 128, byte cap 32 MiB) | `packages/waveforms/src/arrangement-waveform.ts:9-11,149,291-306` |
| 5 | 6.0 MB | 1 string | `__vite__mapDeps` of the entry chunk (external string) | not W3 |

#2 + #3 = 51.4 MB in 438 arrays, which matches the "50.6 MB, ~400 arrays" in the plan. Each array is a per-channel `intervals` buffer of one waveform request, about 110 KB on average (each 4-entry map holds about 0.5 MB per entry).

What is **not** the owner, checked in source and in the snapshot:
- `createNativeTimelinePageManager` (`src/lib/desktop/native-timeline-page-manager.ts`) keeps only page indexes (`uploaded: Map<assetKey, Map<startFrame, accessSeq>>`, cap `nativeTimelineMaximumUploadedPages = 128`). Its plane arrays are locals, copied into one `Uint8Array` that goes to the host, then dropped.
- No `planarPcm`/`Uint8Array` page payloads survive in the snapshot (only 4 `Uint8Array` in a Map, 0.00 MB).
- `packages/waveforms/src/asset-store.ts`: its chunk type is `Uint8Array[]`, and the snapshot holds 0.00 MB of `Uint8Array` data, so it is not an owner.

Why the intervals are so large: `selectWaveformTier` (`packages/waveforms/src/lod.ts:22-46`) picks the coarsest tier whose interval projects to at most `waveformTierSelectionThreshold = 0.125` backing pixels, so the retained data holds up to 8 intervals per backing pixel. The keys in the snapshot all end in `:16` (16 source frames per interval). Changing this threshold would change waveform appearance, which the plan forbids, so it is listed as an option only.

Growth over time (same project, Mac, snapshot ArrayBuffer data by owner):

| | open | playing | change |
|---|---:|---:|---:|
| AudioBuffer | 32.96 MB | 32.96 MB | 0 |
| waveform intervals (#2 + #3) | 14.40 MB (258 arrays) | 51.44 MB (438 arrays) | +37.0 MB |

The playhead follow requests new tiles as it scrolls; old tiles stay in `retainedEntries` because the cap is 32 per clip and there are about 18 mounted clip view models. Worst case before the cap bites is 32 entries x about 0.5 MB x mounted clips, which is more than the whole current renderer footprint. I did not play long enough to reach it.

## 2. Web (Helium, production build): post-GC breakdown

Snapshot reachable 92.09 MB (77.04 MB after open). Renderer footprint 355 MB playing, 170 MB after open (memory-dump private footprint 352.9 MB / 170.2 MB). JS heap used 27.8 MB.

| Owner | open | playing |
|---|---:|---:|
| AudioBuffer (decoded, 2 x 16.48 MB) plus one 11.5 KB `createBuffer` | 32.96 MB | 32.97 MB |
| waveform intervals (Map-owned + generation-shared) | 6.82 MB | 18.49 MB |
| code (V8) | n/a | 10.58 MB |
| external strings (script sources) | n/a | 8.21 MB |
| everything else (objects, closures, arrays, strings, shapes) | n/a | about 21.8 MB |

Memory-dump allocators for the renderer, playing (MB; `malloc` and `partition_alloc` overlap, so they are not additive): cc 107, partition_alloc 116, malloc 105, canvas 33, v8 31, blink_gc 13, shared_memory 11. `footprint` regions: Tag 16 dirty 202 MB, Tag 14 dirty 142 MB (plus 121 MB reclaimable). Playing adds about +180 MB of footprint over open (170 to 353 MB) while the JS heap grows 2 MB, so the growth is native (worklet/WASM, audio, compositor). **I could not attribute it from this data; that is W9.** The heap snapshot cannot see the WASM memory or the worklet realm.

The AudioBuffer is the same single shared object here too (clip ids map to it, `buffersLive: 2`, `bufferBytesLive: 34,571,520` from the in-page decode tracker).

### Does the portable engine still need the full `AudioBuffer` once its paged sources are loaded? No, from source

- Paged sources come from a `AudioPcmSourceDescriptor` (`portable-playback-assets.ts:156-185`, `resolveOrdinaryDescriptors`), which the resolver builds from the file when the clip has no buffer (`audio-pcm-source-resolver.ts:166-244`) and from the buffer when it has one (`:89-108,300-302`).
- `resolveOrdinaryDescriptors` skips every asset that has a buffer (`:166`, `if (asset.buffer || ...) continue`). `registerGraphAsset` then takes the whole-PCM branch (`portable-paged-sources.ts:370-375`: `planarPcm(source.buffer)` into `session.registerAsset`). So with the buffer cache populated, the web engine **installs full PCM**, not pages. Paging and "buffer dropped" are the same change on the web.
- The snapshot already accepts clips without a buffer when persisted source metadata exists (`live-playback-snapshot.ts:405-413,472-482`: asset is emitted as `{assetId, source...}`). Imported and cloud clips carry `sourceDurationSec`, `sourceSampleRate`, `sourceChannelCount`.
- `AudioEngine.registerAsset` (`packages/audio-engine/src/audio-engine.ts:752`) is bookkeeping only; it does not keep the PCM, so `useClipBuffers.ts:279-283` is not a second owner.
- Not verified: the size of the WASM-side copy, and start latency when pages are decoded from the file instead of copied from memory.

## 3. Consumers of `ensureClipBuffer`, `getBuffer` and the clip buffer cache

Producer: `useClipBuffers.ts:156` creates the cache (`:182`); `loadClipBuffer` (`:216`) fetches or reads the file, **decodes the whole file**, registers it with the engine (`:276`) and stores it for every clip that shares the file (`:270`). `ensureClipBuffer` (`:369`) dedupes loads. Timeline wires it at `Timeline.tsx:351` and passes `clipBuffers.preload` to the consumers below.

"Native" means the desktop renderer with the native audio host.

| # | Consumer (file:line) | What it does with the buffer | Needs in native mode |
|---|---|---|---|
| 1 | `hooks/useLocalTimelineMediaRecovery.ts:127,141` | Hydrates every clip at project open, then reports success only if `getClipBuffer(clip.id) !== undefined` | **Nothing**, but the success test must change to a media-available status (it is a hidden dependency) |
| 2 | `lib/resolve-timeline-tracks.ts:185,515` | Attaches `getBuffer(clip.id)` to every `RuntimeClip.buffer` | **Nothing**; this is what makes the buffer reachable from track state |
| 3 | `hooks/useClipWaveformViewModel.ts:67,122` and `lib/audio-pcm-source-resolver.ts:89-108,300` | Buffer identity in the source key, buffer duration for layout, and a buffer-backed descriptor for peaks | **Peaks only**: file descriptor plus persisted `sourceDurationSec/SampleRate/ChannelCount` (both fall back to them already) |
| 4 | `lib/desktop/native-playback-controller.ts:791-803` | Page source: buffer-backed descriptor if present, else `resolveSource(clip)` | **Nothing**: the file descriptor path exists |
| 5 | `packages/audio-engine/src/live-native-projection.ts:316-355` | Buffer for metadata; `retainPcm` is `false` for clips | **Nothing**: persisted metadata path exists (`:340-348`) |
| 6 | `lib/live-playback-snapshot.ts:472-482`, `lib/portable-playback-assets.ts:90,166`, `lib/portable-paged-sources.ts:370` (web) | Buffer selects whole-PCM install | Web only: **nothing once descriptors are used** (section 2) |
| 7 | `lib/bpm-detection-service.ts:49` via `SampleClipPanel.tsx:232` | `ensureClipBuffer(...)` then `analyzeClip` reads the first `getBpmAnalysisFrameCount` frames of each channel | **Full PCM for a prefix only**: read the prefix through the descriptor (`readPages`) on demand |
| 8 | `hooks/useTimelineActions.ts:791` (`jumpToClip`) | Loads the buffer of a clip with none, fire and forget | **Nothing** |
| 9 | `components/timeline/timeline-workspace.tsx:459` (`onRetryMedia`) | Retries a failed/missing load | **Nothing** (retry the availability check) |
| 10 | `lib/undo/exec.ts:581,836`, `undo/section-atomic.ts:269`, `undo/track-entry-executors.ts:324,476` | Reload buffer after undoing a clip delete/section edit so the restored clip plays and draws | **Nothing** (expected: the restored clip needs metadata and the file; verify with a test) |
| 11 | `lib/clip-drag-session.ts:142`, `hooks/useTimelineClipActions.ts:309,426` (duplicate, split) | Copies `clip.buffer ?? getBuffer(id)` to the new clip ids | **Nothing** (expected: `buffer` is already `AudioBuffer | null` in `clip-create.ts`; verify the new clip still draws and plays) |
| 12 | `lib/timeline-section-edit.ts:52,59,102`, `lib/timeline-split.ts:35` | `buffer.duration` for trim/split bounds | **Nothing** (expected: use `sourceDurationSec`; verify) |
| 13 | `lib/export/export-preparation.ts:56`, `lib/export/timeline-export-service.ts:461`, `components/timeline/ExportDialog.tsx:350` | Loads a decoded buffer for clips that have none, per export | **Full PCM, on demand**: already decodes per export; only needs to release afterwards |
| 14 | `lib/clip-create.ts:161,267,331,394,496`, `lib/timeline-audio-import.ts:303,368` (pinned), `hooks/useTrackRecording.ts:630,690`, `hooks/useLocalTimelineMediaRecovery.ts:377` | Writers: store the freshly decoded or recorded buffer | **Nothing to keep**: import and recording already hold the decoded buffer transiently; writing it to the cache is what retains it |
| 15 | `Timeline.tsx:2330` (`clearClipBufferCaches`) | Clears cache and engine assets on project change | Keep; must also clear the new byte-bounded cache |
| 16 | `hooks/useClipBuffers.ts:279-283` (`registerSourceAsset`) | Registers the buffer with `AudioEngine` (bookkeeping) | **Nothing** |

Sampled-instrument, drum rack and granular buffers are a separate path (`SampledInstrumentBuffer`) and are not part of this cache.

## 4. Plan for W3 steps 2 and 3 (and 4)

### Step 2 (re-targeted): byte budget for retained waveform data

- Replace the count cap `MAX_RETAINED_REQUESTS = 32` (`useClipWaveformViewModel.ts:71,310-315`) by one **shared** byte-budgeted LRU for entries that are not part of a mounted clip's current generation. A per-clip byte cap alone would not bound the total (about 18 to 31 mounted view models).
- Reuse the byte accounting of the arrangement scheduler cache (`dataBytes`, `arrangement-waveform.ts`, entry/total caps at `:9-11`) rather than writing a second counter. Pin the entries of the current generation; evict the rest, least recently used first.
- Budget: start at 16 MiB for non-current entries. Expected Mac renderer effect: the +37 MB growth stays under that bound, so about 20 to 35 MB less after a few minutes of playback. The visible 14.4 MB is the floor unless the tier threshold changes.
- Add a diagnostics counter (`waveform.retained-bytes`) so the number is checkable from the perf harness.
- Tests first: a pure unit test of the LRU (insert, pin, evict order, total bytes), and the browser check that scrolls a 30-clip fixture and asserts retained bytes stay under budget while `waveform.cache-misses` does not spike on a return to a recently seen tile.
- Do **not** touch `native-timeline-page-manager.ts` for this step. If a native page budget is wanted later it is a separate item with its own evidence.

### Step 3: native mode does not keep the `AudioBuffer`

1. In `loadClipBuffer`, when running in the desktop renderer with the native host, do not decode the whole file. Verify the file is readable (`readLocalOrCloudAssetFile` status, `inspectAudioSourceMetadata` for length), set a **media status ready** entry, and return. This also removes the transient 33 MB decode at open.
2. Replace the buffer-as-readiness test (`useLocalTimelineMediaRecovery.ts:141`) with that status. Same for any check that treats `getBuffer(...) !== undefined` as "loaded".
3. `resolveTimelineTracks` attaches `null` when the cache has no buffer (already allowed by the type). Waveform, native projection and the page manager already fall back to metadata and `resolveSource` (rows 3 to 5).
4. BPM detection (row 7): read the analysis prefix through `descriptor.readPages` with a small byte-bounded cache; export (row 13) keeps decoding on demand and releases the buffer when the job ends.
5. Gate on desktop-with-native-host only. Browser and the portable path stay as they are until step 4.

Per-consumer checks (the plan's "one check per consumer with an empty cache"): rows 1, 3, 4, 7, 10, 11, 13 each need a test that runs with an empty buffer cache. Rows 2, 5, 8, 9, 12, 14, 16 are covered by the types and existing tests. Existing: `packages/waveforms/src/asset-store.test.ts`, `useClipBuffers.test.ts`, `useLocalTimelineMediaRecovery.test.ts`, `useTimelineActions.test.ts`, `section-atomic.integration.test.ts`, `timeline-export-service.test.ts`, `timeline-audio-import-metadata-only.test.ts`.

Expected effect: about -33 MB of renderer heap on Mac (the AudioBuffer), plus no 33 MB transient at open.

### Step 4 (web, after W9 and step 3 proof)

Same rule, but it also changes how the engine is fed (whole PCM to paged). First add a counter at `registerGraphAsset` for the two branches and measure the WASM-side delta with and without the buffer, then flip.

## 5. Risks

- **Hidden readiness signal**: `getClipBuffer(...) !== undefined` in project hydration (row 1). Missing this marks every clip missing or never finishes hydration.
- **Re-decode latency**: with no buffer, native page hydration decodes from the file through mediabunny (`readPages`). The 30 clips share one asset, and the resolver's descriptor cache holds 32 entries (`audio-pcm-source-resolver.ts:16`), so a project with more distinct files re-resolves descriptors (metadata inspection, optional hashing). Measure time to first play on the 30-track fixture, cold and warm.
- **Undo and drag-copy**: they must work with `buffer: null` and still produce a clip that draws and plays. These are the plan's named risks and rows 10 and 11.
- **BPM detection** silently fails with "Audio buffer is not loaded." if it is not moved to the descriptor (row 7).
- **Waveform appearance**: do not change the tier threshold in step 2. Evicting entries must not blank a visible clip (pin the current generation).
- **Pinned files**: `timeline-audio-import.ts` and its test are pinned; row 14 changes only what the writer does with the decoded buffer after import, not the import path.
- **Web**: dropping the buffer changes the engine from whole-PCM install to paged playback (start latency, page-decode failures for files that cannot be re-read).

## 6. Not measured or not done

- Playback was about 45 s (Mac) and 20 s (web), not minutes, so the retained-waveform growth curve and the 32-entry ceiling are not measured.
- Window size of the packaged app is the Electron default; the web run used 1440x900 at DPR 2. The two waveform totals (51.4 and 18.5 MB) are not comparable for that reason.
- The attribution of the web +180 MB native growth during playback (W9).
- The audio host and main-process numbers were captured (`/tmp/w3-electron`) but are out of scope here.
