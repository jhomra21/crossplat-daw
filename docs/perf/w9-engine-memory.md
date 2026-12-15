# W9 A2: what the web engine's WASM memory is made of (investigation only)

Base: `origin/master` at `89ab2b367`. No product code changed. Everything used to measure is in [`w9a2-evidence/`](w9a2-evidence/); the temporary C++ probe and the three ablation diffs are under [`w9a2-evidence/driver/`](w9a2-evidence/driver/) and were reverted before this commit. This answers the open row "A2: ~70 MB engine state for the 30-track graph" in [w9-web-playback-memory.md](w9-web-playback-memory.md).

## Summary

The ~70 MB is not project state. It is **capacity**: the core is sized for its maximum graph (64 live + 64 ghost nodes, 640 processor slots, 192 instrument runtime slots, 8192 frames per block) and the web build touches all of it when the engine is created. An instantiated engine with an **empty** graph already dirties **65.9 MiB** (66.7 MiB after a 1,875-block render); the 30-track graph adds about 8 MiB on top of that, and the 90 s PCM adds 33 MiB.

| Owner (30-track, whole-PCM, after 5 s of play) | Dirty MiB | Scales with | Cheapest change | Measured saving |
|---|---:|---|---|---:|
| `Core` object: fixed arrays of per-slot state | 38.57 | max capacity, not the project | allocate histories and runtime per owner in prepare (the W2 spectral pattern, 820fa9d7b) | **23.5** (capacity ablation) |
| `graph_stage_buffers` | 24.00 | max_frames_per_block x 128 nodes | ask the worklet for 512 frames, not 8192 | **22.5** (512), 22.9 (128) |
| `bind_process_transport` stack scratch | 5.08 (stack) | fixed, only when a block carries instrument events | build the validation copy for touched nodes only | **4.96** |
| `graph_prepare_scratch` (`GraphRevision[2]`) | 3.02 | node/edge/processor maximums | shrinks with the capacity change above | 2.56 |
| Tap history rings | 3.00 | 3 rings per node (96 for 32 nodes) | ring only for read taps | up to 2.0 (not measured) |
| PCM (host `malloc`, not core) | 32.96 | clip audio | W9 A1 | not part of A2 |
| Host scratch planes, paged storage, static data | about 0.7 | | | |
| **Total** | **107.52** | | all of the above together | **-53.9** (measured, see below) |

The harness reproduces the browser: 107.5 MiB touched here against 105 MB dirty in W9; 37.5 MiB of non-zero 16 KiB pages before the asset here against 37.5 MiB in W9; 80.5 MiB non-zero after play against 83.2.

## Method

- **Real code, no browser.** `w9a2-evidence/driver/measure.ts` loads the product worklet host (`public/audio-worklets/daw-portable-audio-core-host-v2.js`) and the wasm in bun, sends it the same messages the page does (`initialize` with 8192 frames, `register-asset`, `prepare-graph`, `publish-graph`, `transport`, `schedule-sources`, a synth note), then calls `process` 1,875 times (5 s of 128-frame quanta).
- **Graph.** 30 audio tracks reading one 90 s stereo asset (4,320,000 frames, 34,560,000 B) plus the "tier 2" synth track with a Saturator (hi-quality) and a Utility, and the master. Latencies, tails and parameter targets come from the product's own `getEffectTiming` and `compilePortableSynthConfiguration`; the 30 other edges carry the Saturator's PDC delay. `empty` is one source and the master; `t1` is one track with the asset.
- **What "dirty" means here.** After every step the driver calls `mincore(2)` on the wasm memory (16 KiB pages on this Mac) and counts resident pages, then counts non-zero bytes and non-zero pages **only on resident pages**, so measuring does not touch anything. It is the same shape of number as W9's `vmmap` dirty total and non-zero page scan.
- **Owners.** A temporary probe (`driver/w9a2_probe.cpp`, linked into a local wasm only) replaces global `operator new` to log every allocation of 1 KiB or more with a phase tag, and exports `offsetof`/`sizeof` of each `Core` member and `mallinfo`. The driver wraps `exports.malloc` to log the host's own allocations, then attributes resident and non-zero bytes to each `Core` member, each logged block, and the pages that became resident while rendering.
- **Ablations** are local source edits, built and measured, then reverted: [A](w9a2-evidence/driver/ablation-a-stack-scratch.diff), [B (A plus smaller capacities)](w9a2-evidence/driver/ablation-b-capacities.diff). Frames are a driver argument, no source change.
- Stack frame sizes come from a separate build with `-Wframe-larger-than=65536` ([wasm-stack-frames.txt](w9a2-evidence/wasm-stack-frames.txt)).

Units are MiB (1,048,576 B). W9 quotes MB for the PCM (34.56 MB = 32.96 MiB).

## Empty, 1 track, 30 tracks

| Scenario | after initialize | after prepare | after asset | after 5 s play |
|---|---:|---:|---:|---:|
| empty graph, no asset | 65.92 | 66.64 | n/a | 66.69 |
| 1 track + asset | 65.92 | 99.59 (asset first) | 98.89 | 99.66 |
| 30 tracks + synth + asset | 65.92 | 69.45 (graph first) | 102.41 | 107.52 |

Dirty MiB, `probe-*.txt`. The 30-track run was repeated three times with identical totals. Of the 107.52, **65.92 is paid at initialize, before any graph or asset exists**, so the engine cost is almost independent of the project. The empty project in W9 stayed flat because the worklet engine is evidently not running in that case (not checked in the app code); once an engine is instantiated, empty costs 66 MiB.

Going from 1 track to 30 tracks plus the synth adds 7.86 MiB (99.66 to 107.52): about 5.1 is stack from the first instrument events (render growth) and about 2.9 is extra tap rings from prepare. The split comes from the render-growth and prepare deltas, not from separate runs.

## Reconciling with W9's three buckets

Order as the page does it (graph first, then the asset; [probe-t30-graph-first.txt](w9a2-evidence/probe-t30-graph-first.txt)):

| W9 bucket | W9 | Here | Owners |
|---|---:|---:|---|
| Non-zero before any asset | 37.5 | 37.53 (35.69 at initialize, +1.84 at prepare) | `Core` object pages, `graph_prepare_scratch` 3.02, tap rings (touched at prepare) |
| Created after the asset | ~11 | 10.03 (80.52 non-zero pages after play, minus 37.53, minus the 32.96 PCM) | the 5 s render adds 10.0 non-zero pages over the asset step (70.53 to 80.52): about 5.1 is the stack scratch, the rest is audio written into tap rings and stage buffers |
| Zero-written | ~22 | 27.0 (107.52 resident minus 80.52 non-zero pages) | mostly the 24.0 MiB stage buffers (only part of it ever holds audio), plus zero-only pages inside `Core`; the split was not measured per page |

Only **1.89 MiB of the 38.57 MiB `Core` is non-zero bytes.** The rest is zeros and sparse initial values (a `-1` or `1.0f` per element), which still dirty 32.6 MiB of 16 KiB pages (26.8 MiB at 4 KiB pages, what Chrome on x86 uses). Skipping zero-initialization would therefore save at most 5.9 MiB (11.7 at 4 KiB). The saving is in not owning the capacity.

## Owners in detail

### 1. `Core` object: 38.57 MiB (`audio_core_wasm.cpp:324`, `new (std::nothrow) Core{}`)

wasm `Core` is 38.57 MiB (the native one is 45.45 MiB because it also holds `proposed_instruments`, `native_hook_banks` and `native_instrument_events`). W2's work already applies: the 129.8 MiB spectral pools and 96 MiB tap storage are gone from the wasm build too. What is left, from `audio_core_internal.h`:

| Member (line) | Dirty MiB | Elements | Used by this graph |
|---|---:|---|---|
| `instrument_runtime` (1174) | 16.65 | `kNodeRuntimeSlots` = 192 (line 97) x 90,911 B | 1 synth |
| `limiter_histories` (963) | 4.38 | 32 x 140 KB | 0 |
| `eq_histories` (959) | 4.01 | `kMaximumGraphProcessors` = 640 (line 86) | 0 |
| `graph_slots` (904) | 3.02 | 2 x `GraphRevision` | 1 |
| `autofilter_histories` (1044) | 1.82 | 640 | 0 |
| `instrument_config_slots` (1175) | 1.68 | 2 x 64 | 1 |
| `modulation_histories` (960) | 1.50 | 640 | 0 |
| `saturator_histories` (958) | 1.31 | 640 | 1 |
| `gate_histories` (964), `compressor_histories` (965) | 1.26, 0.52 | 32 each | 0 |
| `lofi_`, `utility_histories`, `processor_overrides` | 0.42, 0.39, 0.31 | 640 | 1 (utility) |
| the rest (parameter caches, sample source tables, reverb, granular windows) | about 1.4 | | |

This graph uses two processors and one instrument. Scaling: fixed. Cheapest change: allocate each of these per owner when prepare acquires the slot and free it on reclaim, exactly as 820fa9d7b did for spectral (`audio_core_slots.cpp`). **Measured with a capacity ablation (B: `kMaximumLiveProcessors` 32, `kMaximumGhostProcessors` 8, `kNodeRuntimeSlots` 64): `Core` 38.57 to 15.08 MiB, -23.5 MiB**; what is left in B is instrument_runtime 5.55, limiter 4.38 (sized by the per-node macro, not by processors), config slots 1.68 and gate 1.26, which per-owner allocation would also remove. B is a measurement stand-in, not a shippable change: it lowers real limits.

### 2. `graph_stage_buffers`: 24.00 MiB (`audio_core_graph_render.cpp:7-16`)

`new float[kGraphStageCount * kMaximumGraphNodes * 2 * max_frames_per_block]()` = 3 x 128 x 2 x 8192 x 4 B. Called from `audio_core_wasm.cpp:332`. The `()` zero-fills it, so every page is dirty at initialize, and each node plane is 32 KiB while a render quantum writes 512 B of it (3.0 MiB of pages end up holding audio, 21 MiB stay zero). The host passes 8,192 because the page does: `portable-playback-start.ts:128` (`createPlaybackSession(context, capability, 8_192)`), cap in `portable-wasm-protocol.ts:38`. The live worklet renders 128-frame quanta.

Scaling: linear in max_frames_per_block and fixed in nodes. **Measured**: 512 frames 107.52 to 84.98 (-22.5); 128 frames 83.86 (-23.7). The run had no faults or rejected events. The guard is `daw-portable-audio-core-host-v2.js:3231`: a block larger than the capacity is silenced. So the value must stay at or above the context's render quantum; Chrome can raise it with `renderSizeHint`, which I found no use of in `src`, `packages` or `public`. Stride by prepared node count instead of 128 would be a second step (about 4x on this graph).

### 3. Render stack scratch: 5.08 MiB (`audio_core_process.cpp:92`)

`std::array<InstrumentNodeState, kMaximumLiveNodes> proposed_instruments;` is a local in `bind_process_transport` when `DAW_AUDIO_CORE_USE_PERSISTENT_VALIDATION_SCRATCH` is off, i.e. the wasm build. The frame is **5,818,384 B** (69% of the 8 MiB `-sSTACK_SIZE`), and its default constructors run on every block that carries instrument events (the comment at :81 already notes the CPU cost). The first block with a note-on dirties 5.08 MiB of stack that stays dirty. It does not show in a project without instrument events. Native avoids it by keeping the array in `Core` (line 1179), which is where its 5.55 MiB lives.

**Ablation A**: keep the same stack array as raw aligned storage and placement-new a copy only for nodes that receive events (`ablation-a-stack-scratch.diff`, 2 lines). Render growth 5.11 to 0.15 MiB; total 107.52 to 102.56 (-4.96), three runs identical. A shippable version should hold the copy in a block sized by the instrument node count, not on the stack.

Other large frames in the wasm build: `daw_audio_core_wasm_graph_prepare` 451,632 B (0.43 MiB, runs on the worklet thread once per prepare), `assign_prepared_node` 90,912 B, `reconcile_sample_sources` 70,928 B.

### 4. `graph_prepare_scratch`: 3.02 MiB (`audio_core_internal.h:1492`)

`new GraphRevision[2]`: 1.51 MiB each, sized by node, edge and processor maximums (`kMaximumGraphNodes` 128, `kMaximumGraphEdges` 512, `kMaximumGraphProcessors` 640). All 3.02 MiB are non-zero pages. Ablation B shrinks it to 0.46 MiB (-2.56). Fixed.

### 5. Tap rings: 3.00 MiB (`audio_core_slots.cpp:583-640`)

`prepare_tap_rings` gives every (node, stage) slot a ring at the 4,096-frame floor (:583) = 32 KiB, and `allocate_ring` (:593) deliberately touches every 4 KiB so the callback never page-faults. A 32-node graph has 96 rings = 3.00 MiB, all zero until audio flows (then all non-zero). I did not verify which stage each edge reads; if only one of the three is read, the other two are never read. Cheapest change: ring only the stages a read head uses (up to **2.0 MiB**, computed, not measured). The comment at :582 says the floor exists so a delay raised later still has history, so this trades that guarantee for the memory. Scales per node (3 x 32 KiB), 30 tracks cost 3.0 MiB.

### 6. Allocations that stay small today

- Host scratch planes: 4,260,360 B (`daw-portable-audio-core-host-v2.js:1163-1166`, 130 planes x frames x 4 B). Only 0.05 MiB dirty, because the host only writes 128 frames of each. It would become real if the page rendered larger blocks.
- Paged storage: 16,777,216 B (`audio_core_assets.cpp:19`, 128 slots x 2 channels x 16,384 frames). 0.02 MiB dirty now; **it reaches 16 MiB** once pages are written, which is what the W9 paged variant wrote. That is the ceiling of the paged path and is why A1 (-14 to -24 MiB) is a trade, not a free 34 MiB.
- Static data and other small blocks: about 0.6 MiB.

## Combined effect

`ablation-combined-frames512-b-t30` (A + B + 512 frames, graph first): after initialize **17.38 MiB** (was 65.92), after prepare 20.53, after 5 s of play **53.61 MiB (was 107.52, -53.9)**. 32.96 of the remaining 53.61 is the PCM. The engine without PCM goes from 74.6 to 20.6 MiB. These use the capacity ablation, so the real number depends on how far per-owner allocation goes.

## Result: processor and instrument state per owner

Section 1 landed without lowering any limit: each processor history, its override table and each instrument runtime is a block that prepare allocates when it acquires the slot and reclaim frees after the epoch the owner retired in (an `OwnedSlots` member of `Core`, the spectral pattern of 820fa9d7b). Instrument configurations (two banks of 64) hold a block for instrument nodes only, and on the native build so do the per-node instrument event copies. `native/audio-core/tests/per_owner_state_test.cpp` pins the lifecycle (what each kind holds, storage outliving the fade, kept history across a no-op edit, every owner allocation failing in turn, zero heap events on the callback, destroy, instrument replacement, undo and redo).

| Dirty MiB, `measure.ts --order graph-first` | before | after |
|---|---:|---:|
| empty, after initialize | 65.94 | 31.55 |
| empty, after 5 s | 66.67 | 32.20 |
| t30, after initialize | 65.94 | 31.55 |
| t30, after 5 s (with the 90 s PCM) | 102.55 | 68.19 |
| native `sizeof(Core)` (`daw-core-size-report`) | 39.90 | 4.74 |

Raw runs: [before](w9a2-evidence/core-per-owner-before.txt), [after](w9a2-evidence/core-per-owner-after.txt). What the 31.55 MiB still holds: the stage buffers at the harness's 8,192 frames (24.0), `graph_slots` (3.02) and `graph_prepare_scratch` (3.02). Those are plan-capacity arrays copied by value between plans, not per-owner state, so they need a different change. The native build also keeps `native_hook_banks` (0.51) and `instrument_validation_storage` (5.55, untouched until a node gets events).

## INITIAL_MEMORY and ALLOW_MEMORY_GROWTH

The link flags are `-sINITIAL_MEMORY=268435456 -sALLOW_MEMORY_GROWTH=0 -sSTACK_SIZE=8388608` (`native/audio-core/CMakeLists.txt:505-507`).

**Lowering INITIAL_MEMORY does not lower dirty memory.** W9 saw the 128 MiB regions at 0 dirty while the worklet was not started; pages are only dirty once written. Every owner above is a write, not a reservation. Memory use only drops by touching less (sections 1 to 5).

What the 256 MiB buys, measured on this graph: the heap top (`sbrk(0)`) is 130.8 MiB after play (122.0 MiB in use), so there is about 125 MiB of headroom, which is also the room for whole-PCM assets (about 6 min of 48 kHz stereo float per 125 MiB, at this fixed cost). After sections 1 to 3 the fixed cost falls by about 50 MiB and the PCM room grows by the same. With the paged path (A1) PCM is bounded by 16 MiB of paged storage plus the asset descriptors. A smaller INITIAL_MEMORY is therefore only safe after both of those, and it caps whole-PCM assets: the host mallocs the planes inside the same memory (`registerAsset`, host.js:2603), and `malloc` failure is a rejected asset.

**ALLOW_MEMORY_GROWTH has a real cost here and no memory benefit by itself.**
- The page and the build declare fixed memory as a contract: `build-wasm.sh:30` writes `fixedMemory:true`, `validate-wasm-artifact.ts:18` requires `z.literal(true)`, and `packages/audio-core-wasm/src/index.ts:77-112` rejects a module unless its memory section has minimum equal to maximum equal to `memoryBytes`. Growth needs all three changed and a declared maximum.
- `WebAssembly.Memory.grow` detaches the old `ArrayBuffer`. The host builds persistent views over `memory.buffer` once in `initializeWasm` (`eventBufferView`, input and output planes, `scheduleEventView`, paged staging, recording scratch; 37 uses of `memory.buffer` in the file). Any grow would leave them zero-length until rebuilt, so the host would have to refresh every view after any call that can allocate.
- Allocation happens on the rendering thread. Prepare runs there between quanta (host.js:614-616, which also states the core's prepare "allocates nothing after the first publish"; my probe still logged 96 tap-ring allocations at prepare, so that comment no longer holds for rings). `register-asset` mallocs the PCM there as well. A grow in either would run in the audio thread's time. Grow latency was not measured. Growth would be confined to prepare and asset registration, which are exactly the paths that need the view refresh to be correct.
- It also removes the 256 MiB ceiling as a guard: today an oversized project fails at asset registration; with growth it grows the renderer until the OS says no.

Recommendation: keep fixed memory. If the reduction of sections 1 to 3 lands, consider lowering INITIAL_MEMORY (for example 128 MiB) only together with A1, since it is then a capacity limit rather than a memory saving.

## What was not done

- No browser run. The harness matches W9's totals within 3% but it is bun/JavaScriptCore on a Mac with 16 KiB pages, not Chrome's V8 with its own allocator; the 4 KiB figures above are computed from the same bytes, not measured on a 4 KiB system.
- A cross-check with `vmmap` on the bun process (`probe-t30.json`, `vmmapRegionLines`) showed 80.7 MiB dirty and 96.0 MiB resident in the two touched 128 MiB regions of the 4 x 128 MiB wasm reservation, against 107.5 MiB from `mincore`. The methods disagree by 11 to 27 MiB (mincore counts resident pages that macOS does not report as dirty; I did not establish why). W9's browser number (105 MB) is closer to `mincore`, but the two are not the same quantity, so absolute values are approximate and the savings (differences between runs of the same harness) are the reliable part.
- The 5 s render includes one synth note. A project without instrument events would not pay the 5.08 MiB stack cost. A project with heavier processors pays per-owner state that this fixture does not use.
- Ablation B lowers capacity limits (live processors 32, ghost 8, runtime slots 64). It was only built to see what the per-owner design could remove. Ablation A changes only the stack scratch and was not run against the C++ core tests.
- Tap-ring and stage-by-node-count savings are computed, not measured.
- The W2 notes in the task mention tap rings and Core size; both findings carry over (W2 already removed the spectral pools and the 96 MiB tap storage from the wasm build). The remaining Core capacity and the wasm-only stack scratch were not part of W2.

## Files

- `w9a2-evidence/probe-{empty,t1,t30}.{txt,json}`, `probe-t30-repeat{2,3}.txt`, `probe-t30-graph-first.*`: baseline runs, per-owner rows, render growth, `vmmap` lines.
- `w9a2-evidence/ablation-*`: frames 512 and 128, A, B, B graph-first, combined.
- `w9a2-evidence/core-size-report.{txt,json}`: native `daw-core-size-report` for comparison.
- `w9a2-evidence/wasm-stack-frames.txt`: frame warnings.
- `w9a2-evidence/driver/`: `measure.ts`, `w9a2_probe.cpp`, `probe-cmake.diff`, ablation diffs. Reproduce: build with the probe (`emcmake cmake -S native -B /tmp/w9a2-build/wasm -DDAW_AUDIO_CORE_BUILD_WASM=ON ...` after applying `probe-cmake.diff` and copying `w9a2_probe.cpp` to `native/audio-core/tests/`), then `bun docs/perf/w9a2-evidence/driver/measure.ts t30 --order graph-first`.
