# Drag-across regression, master `ccec02020` against release-fixes `d1bc213ab` (2026-12-22)

macOS, Helium, 120 Hz (budget 8.33 ms), 30-track fixture, production builds. Every number is a median of 3 alternating runs (one run = fresh browser, one warm-up pass, two measured passes, `PERF_ONLY=drag-across`), spread in brackets. Variants are scratch copies of the two source trees under `/tmp/an-scratch`, built with `VITE_CONVEX_URL=https://fixture.convex.cloud NODE_ENV=production bun run build`; none of it is committed. Raw runs: `~/an-results/<label>-r<n>/frames-1/result.json`.

## Which change costs the time

| Build | drag-across paused: long tasks ms | count | fps | worst frame ms | playing: long tasks ms |
|---|---|---|---|---|---|
| master | 545 [543.5..548.5] | 7 | 103.3 [103.2..103.4] | 99.9 [91.9..100.1] | 558 [551..558.5] |
| release-fixes | 680 [677.5..680.5] | 9 | 99.2 [99.0..99.4] | 83.7 [83.4..91.4] | 680 [679..687] |
| release-fixes with master's `src/hooks/useClipDrag.ts` | 554 / 563 (2 runs) | 7 | 102.7 | 99.9 | 556 / 560 |
| release-fixes with `overwrite: true` set to `false` at its three call sites in `useClipDrag.ts` | 556 [544..561.5] | 7 | 102.8 [102.5..103.2] | 99.8 [92.3..100.0] | 563.5 [539..569] |
| release-fixes with mediabunny 1.55.1 (master's) | 683 (1 run) | 9 | 99.3 | 84.2 | 679.5 |
| release-fixes with both sidebar objects built once in a `createMemo` | 136 [107.5..137.5] | 2 to 3 | 110.8 [110.1..110.9] | 58.7 [58.4..59.1] | 25 [0..51] |

Findings:

- The cost comes from commit `e0d27a2ce` "a dropped clip replaces what it lands on" (merged into release-fixes by `da95089f3`, branch clip-edit-fixes). Its `useClipDrag.ts` part is enough: master's file restores master's numbers. Inside that file the live-preview flag `overwrite: true` (passed to `resolveNonDupClipDragPlacement`, `src/hooks/useClipDrag.ts` lines 473, 686, 716 at `d1bc213ab`) is enough: turning it back to `false` restores master's numbers with the drop clearing still in place.
- It is not the mediabunny bump (1.55.1 to 1.66.8, `c6fa01f98`): swapping the library back changes nothing.
- It is new, intended behavior: during the drag the clip now previews where it will land and cuts what lies under it (master removes the dragged clip from the DOM while it hovers another clip, so it does less work). The extra time is a cost of the sidebar fan-out below, not of the preview itself.

## Why the sidebar getter runs

Probe builds of both sources count every read inside the two getters (`sidebar={{...}}` in `src/components/timeline/timeline-workspace.tsx:816` and in `src/components/Timeline.tsx:3188`, release-fixes line numbers) and sample the counters every frame during one drag-across (rf: 325 pointer moves in 335 frames; master: 339 moves in 348 frames).

| | release-fixes | master |
|---|---|---|
| workspace getter evaluations | 11,247 | 9,291 |
| Timeline getter evaluations | 416,191 (= 37.0 x 11,247) | 334,522 (= 36.0 x 9,291) |
| `isPending` / `isLoadingError` / `data` reads of the session query (`settled-query.ts`) | 442,680 each | 356,773 each |
| frames that contain an evaluation | 10 of 335 | 8 of 348 |
| changes of the tracks input (`props.tracks`, `visibleTracks()`, `trackById()`) | 9 | 7 |
| changes of `selectedTrackId` / `selectedTrackIds` | 13 | 13 |
| changes of any value read in the Timeline getter (`userId`, master volume, ready, canEdit, collapsed) | 0 | 0 |
| long tasks (from the frame check) | 9 | 7 |

- The getter does not run per pointer event or per frame. In 324 of 335 frames (339 of 348 on master) it runs zero times. It runs in a burst in the frames where the tracks store changes (the dragged clip enters or leaves a lane, the live preview commits) or the selection changes: 489 workspace evaluations per signal change, so 978 or 1467 in a frame with two or three.
- One burst is one long task. The bursts match the long task counts (rf 10 events, 9 long tasks; master 8 events, 7 long tasks). release-fixes has two more tracks changes per gesture, so two more bursts, about 65 ms each: the +135 ms of long tasks.
- Why a burst is so large: `sidebar={{...}}` compiles to a getter, so every read of `props.sidebar.<x>` rebuilds the whole object. The workspace getter does 37 such reads, each one runs the Timeline object literal (`userId()`, `masterVolume.ready/canEdit/volume()`, `masterCollapsed()`, `selection.selectedFXTarget()`), and `userId()` reads a TanStack query through `withSettledData` (three store reads per call). 489 evaluations is what 30 rows with their bindings do on one change of the tracks input; each reads `sidebar()` many times.
- The redesign this points to: build the object once per change. Wrapping the two literals in a `createMemo` (scratch only) cuts long tasks from 680 to 136 ms paused and from 680 to 25 ms playing, and raises fps from 99.2 to 110.8.

## Not determined

- Why the preview with `overwrite: true` produces two more tracks-store changes than master. The counters show it happens; which moves cause the two extra changes was not traced.
- Decode time (about 20 to 30 ms more in rf in the deep profile) is not explained by this change; see the part 3 section of the deep profile report.
- The memo variant was measured on drag-across only. Other interactions and correctness (selection, rename, freeze buttons) were not checked.
- The regenerated fixture archive has a different hash from the committed `30-track-v2.dawproject.sha256` (generated on this machine, the stored runs used another copy), so absolute numbers in this document are not comparable with the stored comparison.
