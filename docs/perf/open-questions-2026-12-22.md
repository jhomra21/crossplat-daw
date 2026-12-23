# Open questions from the interactions run (Part 3)

Measured 2026-12-22 on the Mac with Helium, production builds of `master` and `release-fixes` (`/tmp/perf-ix/*/dist/client`), fixture `30-track-v2`. The call stacks come from patched scratch copies of the profiling builds, not from the committed code. Nothing here changes app code.

## 1. Why every pointer-driven track change re-fetches `daw-audio-core.manifest.json`

**Finding (measured).** Every manifest fetch comes from one path:

```
fetchArtifact                      packages/audio-core-wasm/src/index.ts:146
 <- loadAudioCoreWasmArtifact      packages/audio-core-wasm/src/index.ts:151
 <- detectPortableWasmCapability   packages/audio-engine/src/backends/wasm-audio-worklet-backend.ts:679
 <- selectPortableWasmAudioWorkletBackend   ...wasm-audio-worklet-backend.ts:696
 <- prepareRuntime                 src/lib/portable-playback-start.ts:119 (call at :38)
 <- startAttempt                   src/lib/portable-playback-start.ts:397
 <- ensurePrepared                 src/lib/portable-playback-start.ts:458
 <- ensureLivePortableSession      src/hooks/useTimelinePlayback.ts:996
 <- paused-preview effect          src/hooks/useTimelinePlayback.ts:~2041
    (nativePlayback.ensureLivePreview(...).then(result => result !== "started" ? ensureLivePortableSession() ...))
```

So each change of the tracks fingerprint while paused builds a new portable session instead of adopting the edit. `keepPausedPortableSession`, `adoptPortableEdits` and `requestTimelineSchedule` did not fire inside the measured window.

Counts per run (one drag gesture, tracks change about every 16 pointer moves):

| gesture | release-fixes | master |
|---|---|---|
| drag-along paused | 11 | 9 |
| drag-across paused | 8 | 6 |
| drag playing (both) | 0 | 0 |

The extra 2 on release-fixes are the 2 extra tracks-store changes from `e0d27a2ce` (see the Part 2 doc).

**Not determined.** Whether the browser build is meant to rebuild instead of adopt while paused. I did not check the adopt conditions, and I did not try a build that adopts.

## 2. Decode work during a drag

**Finding (measured).** The decode is the same rebuild. Each rebuild goes
`prepareRuntime` (portable-playback-start.ts:195) -> `preparePagedSources` (portable-paged-sources.ts:622) -> `readPortableWasmPages` (:338) -> `readPages` (packages/audio-engine/src/media-pages.ts:219) -> `decodeAudioPages` (:699) -> `AudioSample.copyTo` (media-pages.ts:701) and mediabunny's `PcmAudioDecoderWrapper.decode`.

In drag-along paused: 15,264 `copyTo` calls and 7,641 decoder calls. The earlier CPU profile showed about 93 to 101 ms inclusive in decode for drag-along on both builds, so decode is not what separates the builds.

## 3. Memory that stays after closing the project

**Source.** The stored summaries in `~/.factory/tmp/daw-perf-2026-12-22/{master,release-fixes}/_memory/memory-summary.json`. One run per build, so there is no spread. I did not rerun them.

Footprint a (before open) -> d (after close), MB: master 713 -> 953, release-fixes 714 -> 947. The two builds agree within about 2%.

Per process, master, a -> d, MB:

| process | a -> d | what grew |
|---|---|---|
| renderer | 262 -> 370 | malloc 162 -> 227, blink_gc 14 -> 39, shared_memory 3 -> 34; cc 118 -> 56, canvas 26 -> gone, v8 42.5 -> 40 |
| GPU | 264 -> 221 | total drops, but iosurface and ioaccelerator stay high (ioaccelerator 43 -> 157) |
| browser (Helium) | 64 -> 128 | malloc 60 -> 81, shared_memory 4 -> 45 |
| new utility process | absent -> 71..78 | shared_memory about 68; that it is audio-related is inferred, not checked |

JS heap went 37 -> 35 MB, so the remaining roughly 240 MB is native memory, not JS. What the heap still holds after close: closures through PromiseReaction and scope chains, and a retained `WasmNativeModule`.

**Not determined.** Which object owns each block, and whether it is a leak or allocator retention. One run per build cannot show growth. Repeating open, use and close several times in one browser would show whether it grows.

## 4. "Editor never mounted after New project"

**Where it comes from.** `tools/performance/contract/drive.ts:33`: a 60 s loop that re-clicks "New project" until the editor mounts. `session.ts` retries that step up to 3 times.

**Ruled out.** All four dists contain `fixture.convex.cloud`, so the missing `VITE_CONVEX_URL` is not the cause.

**Reproduction attempt.** 24 fresh-Helium starts (12 release-fixes, 12 master), console, exceptions and network captured (script was a scratch file, not committed).

- 0 failures. The editor mounts about 520 ms after navigation; the button is seen at about 270 ms.
- One release-fixes start needed a second click: the first click landed before the handler was attached. The loop's own comment describes this, and the loop handles it.
- Every start logs the same errors, and the editor still mounts: 401 on `/api/convex-auth/token`, `ERR_ABORTED`, and an uncaught `[CONVEX FATAL ERROR] Couldn't parse deployment name fixture`.

**Not determined.** The failure did not reproduce, so I cannot say whether it is the app or the harness. The only lost-click mechanism I saw is the click-before-handler race that the loop already covers. If it returns, the harness already writes the screenshot and page text on failure; that is the place to look.
