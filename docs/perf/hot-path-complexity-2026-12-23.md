# Hot-path complexity (2026-12-23)

Diagnosis only. Source: `d1bc213ab` (file paths and lines are from that commit).
T tracks, C clips, N MIDI notes, E automation lanes, P points per lane, V rendered clips, K moved clips.

**Status of this draft: everything below is read from code. Nothing is measured yet.**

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
| `monorepo-new`, `daw-effect-research` | No timeline to learn from: `monorepo-new` holds only API code (26 TS files), `daw-effect-research` is the Tone.js package | checked |
