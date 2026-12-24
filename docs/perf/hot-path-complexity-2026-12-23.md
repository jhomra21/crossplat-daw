# Hot-path complexity (2026-12-23)

Diagnosis only. Source: `d1bc213ab` (file paths and lines are from that commit).
T tracks, C clips, N MIDI notes, E automation lanes, P points per lane, V rendered clips, K moved clips.

**Status: Part 3 (profiles) and the cause experiments are measured. Parts 1 and 2 are the earlier code reading; where Part 3 disagrees, Part 3 wins.**

## Summary, sorted by measured cost

Times are main-thread time unless said. "Proven" means a one-change experiment with 3 alternating runs per side. "Measured" means profiles or runs without an experiment. Sizes are tracks; table of fps by size: `stress-growth-2026-12-22.md`.

| # | Interaction and cause | Where | Now | Needed | Cost by size | Status | Root change (design note) |
| - | --- | --- | --- | --- | --- | --- | --- |
| 1 | Anything after the first pointer press: warped-clip stretch render | `audio-stretching.ts:741` | O(warped audio) on the main thread | off the main thread | about 100 s at about 94% busy at 57; first Play starts after 36 s at 30, 93 s at 57 (the link to the render is inferred) | measured | render in a worker; start with what Play needs |
| 2 | Drop onto another clip (trim goes through local control) | `local-control-state.ts:208`, `local-control-execution.ts:1035` | O(project) canonicalize + SHA-256, several times per edit | O(changed entities) | 1.2 s per drop at 30 tracks, 240 clips | measured | per-entity digests; hash once |
| 3 | Scrub with a kept paused session: schedule compile per move | `portable-playback-start.ts:470`, `useTimelinePlayback.ts:1346` | O(C + N) per move | O(1); seek on Play | 1.0 ms/move at 6 ladder tracks; 8 to 13 ms at 30 tracks by clips and notes | proven: 33 -> 119 fps | a paused locate records the position only |
| 4 | Drag: everything that reads the tracks reruns per position update | `Timeline.tsx:1004` | O(T + C + N) per update | O(moved clips) | 68 / 147 / 209 / 196 ms per update at 6 / 30 / 57 / 100 | proven: along 10 -> 39 fps, across 53 -> 88 | committed tracks for every reader except lanes and drag planning |
| 4a | - sidebar getter (`s6-` item) | `Timeline.tsx:3188` | O(T + D) | O(changed) | 6 / 26 / 49 / 43 | measured | `s6-` |
| 4b | - schedule fingerprint | `useTimelinePlayback.ts:1957`, `playback-session-reconciliation.ts:195` | O(C + N), serialized twice | O(1) | 1 / 18 / 18 / 20 | measured | revision number bumped by edits |
| 4c | - effect rows: panel sync and `desiredFx` | `useEffectsPanelAudioSync.ts:382`, `Timeline.tsx:470` | O(T + D) | 0 for a clip move | 5 / 19 / 31 / 33 | measured | depend on effect rows and track ids, not clip content |
| 4d | - snapshot compile and export-row capture, Play never pressed | `create-playback-snapshot-compiler.ts:66`, `capture-local-export-render-rows.ts:15` | O(C + N + points) | 0 during a drag | 6 / 20 / 26 / 23 | measured | compile when something consumes it |
| 4e | - resolve, MIDI normalize, deep compare | `resolve-timeline-tracks.ts`, `reuse-equal.ts` | O(C + N) | O(moved) | 0 / 13 / 16 / 18 | proven small: D and E change nothing measurable | lower priority |
| 4f | - undo history clone | `useTimelineHistory.ts:610` | O(C + N) | 0 during a drag | 0 / 7 / 7 / 8 | measured | clone at commit |
| 5 | Scrub: eager automation read rebuilds panel props and all effect rows | `Timeline.tsx:2963` (`s6-` item) | O(T + D) per move, routing T^2 | O(visible lanes) | 8 / 14 / 23 ms per move at 6 / 30 / 57 | proven: 16 -> 111 fps, worst 592 -> 75 ms | read the values where they are shown |
| 6 | Selection change | same readers as row 4 | O(T + C) | O(selected) | 77 / 103 / 138 / 206 ms per click at 6 / 30 / 57 / 100 | measured | as row 4 |
| 7 | Sideways scroll | `TrackLane.tsx` | O(C) | O(visible) | 9 / 14 / 17 / 18 ms per wheel event | measured | virtualize rows; search clips by time |
| 8 | Automation points normalized and sorted twice per lane per playhead value | `automation.ts:118`, `useTimelineAutomationController.ts:1065` | O(E * P log P) | O(E log P) | about 0.8 ms per scrub move at 57 | measured | normalize at edit and load only |
| 9 | Routing index rebuilt per track | `track-routing-core.ts:125` | O(T^2) | O(T) | 0.1 to 1 ms per drag update; small on scrub at 57 | measured | build the index once |

**Not measured:** cost per frame while playing (only scrub and scroll during playback, at 6 to 57), multi-clip drag, gain or automation edits, undo. Scrub at 100 tracks (a modal covered the ruler). Their entries below are read from code.

## Part 1: inventory

### Drag (one clip, paused). Per changed snapped position (`useClipDrag.ts:486`)
| Step | Where | Now | Needed |
| --- | --- | --- | --- |
| New draft-edit map | `useTimelineProjectionState.ts:543` | O(K) | O(K) |
| `placementTracks` resolves the whole project | `useTimelineResolvedModel.ts:126`, `resolve-timeline-tracks.ts:440` | O(T + C + N log N) | O(K) |
| `normalizeMidi` for every MIDI clip: schema parse, ID sets, 5 sorts | `resolve-timeline-tracks.ts:510`, `shared/src/midi.ts:300`, `:238` | O(N log N) | 0 (normalize on load and on edit) |
| `applyTrackMix` -> `normalizeTrackRouting` rebuilds a track index per track | `track-routing-core.ts:125-126` | **O(T^2)** | O(1) per changed track |
| Clone and `attachClipBuffer` every clip, sort every track | `resolve-timeline-tracks.ts` end of `resolveTimelineTracks` | O(C log C) | O(K) |
| `reuseResolvedTracks` deep-compares every clip and note (`Object.entries` + `Map` per object) | `reuse-equal.ts:8` | O(C + N) | O(K) (no diff needed if unchanged objects are never rebuilt) |
| `trackLookup` full index | `useTimelineResolvedModel.ts:148` | O(T + C) | O(K) |
| `timelineDurationSec` | `Timeline.tsx:1154` | O(C) | O(log C) |
| `buildTrackTree`, layout, then `sameData` on the layout | `Timeline.tsx:1296` | O(T) | 0 (clip moves do not change layout) |
| Audio mixer `updateTrackGains(all)` | `useTimelineAudioLifecycle.ts:16` | O(T) or more | 0 |
| Selection reconcile | `useTimelineSelectionState.ts:49`, `timeline-selection.ts:82` | O(T + C) | O(selected) |
| Schedule fingerprint: `JSON.stringify` of every clip and note, then that string is stringified again | `useTimelinePlayback.ts:1943`, `playback-session-reconciliation.ts:~250` | **O(C + N)** | O(1) (revision counter) |
| Pending-hydration scan | same effect | O(C) | O(1) |
| After the first Play (paused session kept): adopt the edit, which fingerprints again and compiles a full snapshot | `playback-session-reconciliation.ts` `requestTimelineSchedule`, `live-playback-snapshot.ts:300-600` (`structuredClone`) | O(T + C + N + E*P) | nothing until drop |
| Workspace memos over all tracks: overview paths, group overviews, keyboard rows, tab stop, hierarchy, sidebar rows | `ArrangementOverview.tsx:38`, `timeline-workspace.tsx:236-300`, `timeline-keyboard-navigation.ts:19`, `TrackSidebar.tsx:171-300` | O(T + C) | O(changed tracks) |
| Eager `sidebar={{...}}` and panel props | `Timeline.tsx:2963`, `:3188`, `timeline-workspace.tsx:816` | covered by the `s6-` work, not repeated here | |

Drag across lanes adds one `selectPrimaryClip` per lane change. Multi-clip drag costs the same whole-project work; only K grows.
Pointer-move planning itself (`visiblePlacementTracks`, `resolveNonDupClipDragPlacement`) is cached per snapshot and is rebuilt after every resolve: O(T) per change.

### Scrub, paused. Per pointermove (`usePlayheadControls.ts:96`)
| Step | Where | Now | Needed |
| --- | --- | --- | --- |
| `cancelAutomationSchedules` then `applyAutomationAtTimelineSec` for every lane | `useTimelinePlayback.ts:1341`, `audio-engine.ts:643,656` | O(E) + next row | O(E) |
| `normalizeAutomationPoints` per lane: new `Map`, new objects, sort with `localeCompare` | `automation.ts:118`, `automation-parameters.ts:652` | **O(E * P log P)** | O(E log P) |
| The same again for the UI values, after copying the points | `useTimelineAutomationController.ts:1065`, `automation-parameters.ts:724` | **O(E * P log P)** | O(visible lanes * log P) |
| Kept paused session follows the locate | `useTimelinePlayback.ts:1346` -> `:981` | unknown until profiled | O(1) |
| `insertMarker` object replaced | `insert-marker.ts`, `timeline-workspace.tsx:644` | overlay only | O(marker rows) |
| Panel props re-evaluated per playhead change | `Timeline.tsx` `panelsProps` | covered by `s6-` | |

### Playing
`tick` publishes the playhead at a bounded rate (`useTimelinePlayback.ts:510`). Each publication runs the UI automation evaluation above: **O(E * P log P) per published frame**.
Scrub while playing calls `portableBrowserPlayback.seek` then `followPortableEdits`, which fingerprints the whole project (O(C + N)) per pointermove.

### Sideways scroll. Per scroll event
`updateScrollLeft` (`useTimelineViewport.ts`) changes `visibleStart`. Each lane filters all of its clips (`TrackLane.tsx` `isClipWithinRenderRange`), rows are not virtualized vertically, so O(C) per event plus O(V) redraw. Needed: O(T_visible * log C_track + V).

### Gain, fade, warp, automation edit, undo
Every clip edit goes through `committedClipEditsById` (`useTimelineProjectionState.ts:325`) and so through the same whole-project resolve, lookup, fingerprint and snapshot chain as one drag step, once per commit. Undo applies through the same overlays or reloads the whole local snapshot (`loadSnapshot`, O(T + C)).
An automation edit replaces the lane array and re-evaluates every lane (O(E * P log P)).

### Selection change
`selectedClipIds` is passed to every lane; each rendered clip re-reads it (O(V)). `clipTabStopId` scans all tracks and sorts (`timeline-keyboard-navigation.ts:19`): O(C log C). Needed: O(changed selection).

### Play
Full snapshot compile with `structuredClone` of tracks, effects and automation, plus two `JSON.stringify` fingerprints of the snapshot. Once per press, linear in project size. Linear is expected here.

## Part 2: patterns that solve each problem

| Problem | Pattern | Source read |
| --- | --- | --- |
| Rebuild everything, then deep-diff to recover identity | Keyed store with fine-grained updates: change only the moved clip. `AGENTS-solid.md:24` ("Use `createStore` for nested objects with fine-grained reactivity"); `solid-primitives/packages/immutable/README.md:63` (store + `reconcile` is more efficient than diffing immutable copies) | yes |
| Apply a draft move | Overlay only the moved clips (and their source and target tracks) on already resolved tracks. The project has this shape already for freezes: `project-track-freezes.ts` keeps unchanged track identity | yes |
| Normalizing MIDI and automation on every read | Normalize once at the persistence and edit boundaries. `automation-parameters.ts:680` already states "Automation points are normalized at persistence and editing boundaries", yet both callers normalize again | yes |
| Routing index rebuilt per track | Build the index once per resolve and pass it in (AGENTS.md: use `Map`/`Set`, avoid O(n^2)) | yes |
| Fingerprinting by serializing | No reference covers it. Design note: a revision number bumped by edits, or identity comparison of the unchanged track objects | none read |
| Rows and clips off screen | Vertical virtualization: `opencode/packages/app/src/session/timeline/virtualizer.tsx:169` (`createVirtualizer` with a range extractor), `solid-primitives/packages/virtual` (`createVirtualList`, fixed row height only) | yes |
| Visible clips within a track | No reference covers a time-interval lookup. Clips are already sorted by start, so a binary search plus a max-end prefix would do | none read |
| `monorepo-new`, `daw-effect-research` | No timeline to learn from: the local `monorepo-new` clone holds only API code (26 TS files), `daw-effect-research` is the Tone.js package. The `monorepo-new` video editor now has its own repo, covered below | checked |

### Main reference for drag, scrub, scroll and waveforms: `diffusionstudio/editor`

[github.com/diffusionstudio/editor](https://github.com/diffusionstudio/editor) at `eea968f`: SolidJS, entities in a `koota` store, one canvas for the whole timeline. It is MPL-2.0, so take the patterns and copy no code. Everything here is read from source; nothing was run or measured. Paths are under its `apps/web/src/`; `runtime/` means `packages/runtime/src/`.

**Patterns to take**
- **A drag writes only what it moves.** The origin is noted on each dragged clip and only those clips are written (`engine/timeline/drag.ts:71-75`, `:121-139`). Overlaps are settled at drop, among the siblings of the sequences the clips landed in (`drag.ts:95-101`, `engine/overlap.ts:32-57`). Undo keeps one before/after entry per changed property (`engine/history.ts:262-272`). The file writer is debounced by 120 ms (`projects/edits.ts:20`, `:160-163`).
- **One draw pass on one canvas** reads the current state (`engine/timeline/timeline.ts:25-84`). Top-level rows outside the visible time range are skipped (`engine/timeline/render/layers.ts:73-78`).
- **Scroll and zoom are plain view data** that no reactive reader observes (`engine/timeline/view.ts:5-13`). The controller still reports them to the debounced file writer, without undo history (`engine/timeline/controller.ts:71-74`, `:177`).
- **Waveform peaks** are derived once per file, cut for the visible stretch plus 50% on each side at one peak per pixel, and cut again only when the view leaves that margin or the zoom changes. A newer request replaces the queued one (`engine/timeline/peaks.ts:19`, `:90-105`, `:186-229`, `:252-257`).
- **Solid hears only about row structure changes**, compared by entity and flags, with no deep data comparison (`engine/hooks/use-timeline-index.ts:26`, `:37-54`).

**Limits: do not take these**
- **It redraws when nothing changed.** The engine loop requests the next frame unconditionally and runs every system, including the timeline, which clears and repaints the whole canvas (`engine/create-engine.ts:189-196`, `:234-244`; `timeline.ts:43-44`). The loop stops only for export (`context/render.ts:90`) and disposal. Draw on change instead.
- **The row tree is rebuilt every frame, twice:** for drawing (`layers.ts:91`) and for the Solid hook, which then walks it to compare. A sequence also probes its clips for keyframes while building (`runtime/queries/timeline-index.ts:36-47`, `:111-112`). So an idle frame is at least O(T + C). Playback also visits every visible node per frame (`runtime/systems/playback.ts:451-454`).
- **No vertical culling.** Rows above or below the canvas are still drawn if their time range is visible (`layers.ts:73-86`).
- **No time culling inside a row.** A sequence draws all of its clips (`layers.ts:133-140`, `engine/timeline/render/clip.ts:38-129`). A DAW track is this case.
- **Snapping walks the whole scene per dragged clip per frame** (`drag.ts:134`, `engine/timeline/snapping.ts:41-67`, `:79-114`). With N clips and D dragged, that is O(N * D^2) per frame.
- **The drag is applied from inside the draw** (`clip.ts:249-254`). By reading, a selected top-level clip that is wholly off screen in time gets a drag origin but never moves. Not run.

**Does it solve our hot paths?** "Solves" means the design does not have the cost, not that the change drops into our code.

| Our hot path (summary row) | Verdict | Why |
| --- | --- | --- |
| 1. Warped-clip stretch render | Partly | Stretches decoded buffers as they play, for visible clips only (`runtime/systems/playback.ts:188-201`, `runtime/media/audio.ts:166-209`), so there is no whole-project render after opening. It still runs on the main thread (no worker in the runtime) |
| 2. Overlap drop hashes the whole project | Partly | Touches only the affected siblings. It has no canonical snapshot or digest like our local control, so it does not show how to keep those guarantees |
| 3. Paused scrub compiles the schedule | Solves | There is no compiled schedule. A paused decoder is only reset (`playback.ts:188-201`). Same direction as experiment C |
| 4. Drag: resolve, MIDI normalize, deep compare (4e) | Solves | Only moved clips are written; nothing is re-resolved or diffed |
| 4a, 4c. Drag: sidebar and effect rows | Partly | The structure-only signal keeps a clip move away from row readers. The signal itself costs a rebuild and walk of the row tree every frame |
| 4b, 4d. Drag: fingerprint, snapshot compile, export capture | Solves | No step on its drag path serializes or compiles the project. Playback reads live state per frame |
| 4f. Drag: undo clone | Solves | One entry per changed property |
| Multi-clip drag (not measured here) | Does not | Writes stay limited to dragged clips, but snapping is O(N * D^2) per frame |
| 5. Scrub rebuilds panel props and effect rows | Solves for the timeline | The canvas reads the playhead when it draws, and the row signal does not change. Its inspector panels were not checked |
| 6. Selection change | Solves | Only the clips entering or leaving the selection change (`engine/editor.ts:391-408`); the next frame shows it |
| 7. Sideways scroll | Partly | No reactive readers rerun, but every frame still builds the row tree and draws every clip of a visible track: O(T + C) |
| Rows off screen vertically | Does not | Use the virtualizer references in the table above |
| Clips off screen within a track | Does not | Needs a time-interval lookup, as in the table above |
| 8. Automation normalized and sorted on every read | Partly | Keyframes are re-sorted when they change, not when read (`runtime/world/observers.ts:91-97`). Its Web Audio parameter automation was not compared |
| 9. Routing index rebuilt per track | Does not | Nothing comparable in the code read |
| Waveforms (not one of the measured hot paths) | Solves the recompute | Ours recomputes the layout, request plan and a serialized plan key per rendered clip when the visible range changes (`src/hooks/useClipWaveformViewModel.ts:125-170`, our repo). Its margin test skips that work for small scrolls |

**Net:** take the write-only-what-moved drag, the unobserved scroll position, the margin-based peak window and the structure-only signal. Add what it lacks: vertical and time culling, a snap-target list built once at drag start, and drawing only on change.

## Part 3: measured cost

One profiled run per project and gesture (exploratory), unminified profiling build of the same source, Helium, paused, M-series Mac, lid open, no sleep. Profiler overhead is included, so compare sizes and shares, not absolute fps.
A drag along applies 10 snapped positions whatever the project size (5 across lanes), so drag cost is per position update, not per pointermove.

### Drag along one lane, ms of main thread per position update (excludes the drop digest and time-stretch)

| Cost | 6 tracks | 30 | 57 | 100 | Grows with |
| --- | ---: | ---: | ---: | ---: | --- |
| Eager `sidebar` getter (`s6-`) | 6 | 26 | 49 | 43 | T, devices |
| Other app code | 27 | 15 | 21 | 16 | mixed |
| DOM, style, native | 16 | 16 | 21 | 16 | V |
| Schedule fingerprint (`useTimelinePlayback.ts:1957`, `:393`) | 1 | 18 | 18 | 20 | N |
| `desiredFx` and other `Timeline.tsx` | 2 | 9 | 15 | 17 | T, devices |
| Effects panel row sync (`useEffectsPanelAudioSync.ts:382`) | 3 | 10 | 16 | 16 | T, devices |
| Playback snapshot compile (`create-playback-snapshot-compiler.ts:66`), Play never pressed | 2 | 11 | 14 | 13 | C, N, automation points |
| Export row capture (`capture-local-export-render-rows.ts:15`) | 4 | 9 | 12 | 10 | devices, automation points |
| GC | 2 | 7 | 10 | 8 | |
| Panel props | 3 | 6 | 9 | 9 | T |
| Resolve: `normalizeMidi` | 0 | 6 | 6 | 8 | N |
| Undo history clone (`useTimelineHistory.ts:610`) | 0 | 7 | 7 | 8 | N |
| Resolve: `reuseResolvedTracks` | 0 | 5 | 7 | 7 | C, N |
| Lanes and clips | 2 | 4 | 6 | 6 | V |
| Resolve: rest, including routing | 0 | 2 | 3 | 3 | T, C |
| **Total** | **68** | **147** | **209** | **196** | |
| Worst frame, ms | 32 | 117 | 174 | 535 | |

100 tracks delivered only 6 pointermoves in the 750 ms gesture, which is why its total is not above 57.
Resolving the project (the last four resolve rows) is about 16 ms of 209. Most of the cost is in other readers of `renderTracks()` that do not need a half-finished drag.

### Single-variable projects (30 tracks), same unit

| | clips/track 1 / 8 / 32 | notes/clip 8 / 64 / 256 | automation points 0 / base / 1000 | devices 0 / 8 |
| --- | --- | --- | --- | --- |
| Total per update | 101 / 104 / 169 | 112 / 104 / 167 | 108 / 104 / 267 | 112 / 120 |
| Schedule fingerprint | 1 / 7 / 28 | 2 / 7 / 27 | flat | flat |
| Snapshot compile | 3 / 6 / 15 | 4 / 6 / 13 | 6 / 6 / 38 | flat |
| Export row capture | flat | flat | 3 / 3 / 75 | 2 / 5 |
| History clone | 0 / 3 / 11 | 1 / 3 / 10 | flat | flat |
| `normalizeMidi` + reuse compare | 1 / 5 / 17 | 2 / 5 / 16 | flat | flat |

Every row is linear in its variable. The only super-linear step found on the drag path is routing normalization (T^2), and it costs 0.1 to 1 ms per update.

### Scrub, paused, ms per pointermove (excludes time-stretch)

| Cost | 6 | 30 | 57 |
| --- | ---: | ---: | ---: |
| `Timeline.tsx` (`desiredFx` over every effect row) | 1.2 | 4.3 | 7.5 |
| Effects panel row sync (routing rebuilt per track) | 1.0 | 3.2 | 5.5 |
| Panel props | 1.0 | 2.8 | 4.7 |
| Total | 8 | 14 | 23 |

Trigger: `panelsProps()` reads `automation.evaluatedValuesByTargetKey()` eagerly (`Timeline.tsx:2963`, an `s6-` item), so every playhead value rebuilds the panel props and reruns the effect-row work for all tracks. `normalizeAutomationPoints` runs twice per lane per move (8,342 calls for 97 moves at 57 tracks).
Playing and paused-again scrubs look the same (25 to 35 ms at 30 and 57 tracks).
100 tracks: not measured. A dialog backdrop covered the ruler when the scrub started.

**Paused session.** When a paused portable session is kept, each scrub move calls `ensureLivePortableSession` -> `seek` (`portable-playback-start.ts:470`), which compiles the whole project's frame schedule. Single-variable projects, ms per move: clips/track 1 / 8 / 32 = 4.7 / 8.0 / 11.6; notes/clip 8 / 64 / 256 = 3.0 / 8.0 / 13.3. At 30+ ladder tracks playback fails with an engine error, so no session survives and the cost does not show.

### Sideways scroll, ms per wheel event
6 / 30 / 57 / 100 tracks: 9 / 14 / 17 / 18 (lanes and clips 0.6 / 1.1 / 1.9 / 3.8). Mild growth.

### Once per edit or per load
- **Drop that overlaps another clip.** The app trims the other clip with a `timeline.range.delete` through local control, which canonicalizes and SHA-256 hashes the whole project snapshot on the main thread, more than once: 750 ms in the digest plus 440 ms in the rest of the transaction at 30 tracks and 240 clips (`local-control-state.ts:208`, `local-control-execution.ts:1035`). Verified by the new `controlCommits` row. A drop without overlap does not take this path.
- **Warped-clip time-stretch** (`audio-stretching.ts:741`) renders on the main thread after the project opens. It took about 3.9 s of CPU inside a 6 s window at 30, 57 and 100 tracks, and it lands on whatever the user does first.

### Call counts per gesture (precise coverage)

| | 6 | 30 | 57 | 100 |
| --- | ---: | ---: | ---: | ---: |
| `resolveTimelineTracks`, drag along | 11 | 11 | 11 | 4 (3 updates) |
| `normalizeMidi`, drag along | 4,031 | 12,265 | 23,793 | 14,632 |
| `sameData`, drag along | 65,867 | 1,485,600 | 1,692,743 | 1,259,935 |
| `normalizeTrackRouting`, drag along | 518 | 2,550 | 4,725 | 2,834 |

(The 100-track count pass applied 3 updates, not 10.)

### Requester leads, checked
- Drag resolves the whole project per update: true, but it is under a tenth of the cost.
- `applyTrackMix` -> T^2 routing: true in the code, under 1.5 ms per update in the resolve path. The same function costs more on scrub, called from the effects panel sync.
- Scrub cancels and reapplies all automation: true but small (about 0.4 ms per move at 57 tracks).
- Scrub calls `ensureLivePortableSession` with a paused session: true, and it is the large one (see above).
- `insertMarker` read at `timeline-workspace.tsx:644`: about 0.2 ms per move.

## Cause experiments

One change per build, in a scratch copy. Production (minified) builds, no profiler, 3 alternating runs per side, medians [min-max]. 57 tracks unless said. Every run waited until the main thread was quiet after a first click (see below). These are evidence, not proposed fixes.

| Change | Gesture | fps before -> after | Main-thread ms, per gesture | Worst frame ms | p95 frame ms |
| --- | --- | --- | --- | --- | --- |
| B. Read `evaluatedValuesByTargetKey` through a getter (`Timeline.tsx:2963`) | paused scrub | 16 [15-18] -> 111 [107-112] | 1378 -> 563 (22.6 -> 4.3 ms/move) | 592 [583-599] -> 75 [75-83] | 342 -> 10 |
| A. Every reader of `renderTracks` except the lanes sees committed tracks while dragging | drag along, 10 updates | 10 [10-11] -> 39 [39-41] | 1415 -> 968 | 292 -> 142 | 292 -> 67 |
| A | drag across and back, 5 updates | 53 [53-55] -> 88 | 1416 -> 693 | 217 -> 150 | 75 -> 13 |
| C. A paused locate no longer seeks the kept session (30 tracks, 256 notes/clip) | paused scrub | 33 [32-33] -> 119 [119-120] | 1551 -> 220 (15.1 -> 1.5 ms/move) | 158 -> 16 | 151 -> 10 |
| D. Reuse normalized MIDI of unchanged clips | drag along | 10 -> 21 [11-21], not separable from noise | 1415 -> 1885 [1496-1917] | 292 -> 199 [158-268] | |
| E. Apply the draft on top of resolved tracks, no re-resolve | drag along | 10 -> 8 [8-8] | 1415 -> 1496 [1490-1506] | 292 -> 267 | |

What each shows:
- **B** proves the largest scrub cost is the eager read, not the automation evaluation. Not checked: that the device panel knobs still follow automation during a scrub with the getter.
- **A** proves that a third to a half of the drag cost is work that reads a half-finished drag and does not need it. The dragged clip still moved on screen (10 distinct positions during drag along, against 5 before), dropped at bar 3, and a cross-lane drop landed on the target track.
- **C** proves the paused-session seek is the scrub cost when a session is kept. Pressing Play after the scrub started at the scrubbed position in both builds (3.672 s after 1 s).
- **D and E** do not help. Making the resolve cheaper is not enough, because every reader of the tracks still reruns. D's runs vary too much to rank.
- On the base build, a cross-lane drag started right after another drag sometimes moved nothing (a single run alone dropped correctly). Cause not found: harness or app.

**Background render after the first click.** At 57 tracks the main thread stays about 94% busy for about 100 s after the first pointer press (30 samples of 2 s at 93-96%, then quiet 38 s later; 96-98 s in all 15 experiment runs). With no press it stays idle for at least 90 s. Every gesture in that window is slower, including the earlier exploratory fps numbers. The profiles attribute it to the warped-clip stretch render (`audio-stretching.ts`), which runs on the main thread.
