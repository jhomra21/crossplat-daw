# Crossfades between adjacent audio clips (ARR-21)

Status: plan, phase 1. Nothing is implemented. Branch `crossfades` (based on `clip-edit-fixes`).

## 1. Ableton behaviour to match

Source: Live 12 reference manual, [6.8 Audio Clip Fades and Crossfades](https://www.ableton.com/en/live-manual/12/arrangement-view/#audio-clip-fades-and-crossfades) (fetched as HTML; the page text is quoted below). The local reference image is `docs/ableton-ui-reference/crossfaded-clips.png` (see `clip-appearance.md`, "Fades and crossfades"). The QA row is ARR-21 in `origin/qa-workflows:docs/qa/core-workflows.md`.

What the manual states (verbatim where quoted):

| Topic | Manual |
| --- | --- |
| Scope | "adjacent clips on the same audio track can be crossfaded." Audio clips only. MIDI clips have no fades or crossfades. |
| Create by drag | "Click and drag a fade handle over the adjacent clip's edge to create a crossfade." |
| Create by command | "Select a range of time that includes the boundary between the adjacent clips and execute the Create Crossfade command from the Create menu." For a single clip's edge the same shortcut is "Create Fade In/Out ... CtrlAltF (Win) / CmdOptionF (Mac)" on a range that "includes the clip's beginning or end". The range sets the fade length. |
| Look | The overlap region shows two crossing curves, a darker tinted fill and a diamond at the crossing; the border between the clips stays a thin dark line (`clip-appearance.md`, from `crossfaded-clips.png`). |
| Edit | "Click and drag the slope handle to adjust the shape of the crossfade's curve." "Creating and editing crossfades is similar to creating and editing start and end fades": Fade In Start / Fade Out End handles change duration, the slope (curve) handle shapes it, handles are hollow squares that appear on hover. |
| Remove | "Selecting a fade handle and pressing the Delete key deletes the fade" (the 4 ms default only applies when Create Fades on Clip Edges is on; the app has no such setting, ARR-20). |
| Limits | "Fades cannot cross a clip's loop boundaries." "A clip's start and end fades cannot overlap each other." "When a fade handle is selected, a dotted black line will appear on the relevant clip to indicate the limit for that handle. This is especially useful when editing crossfades, because one clip's loop boundary may be hidden under the other clip." |
| Ownership | "fades are a property of clips rather than the tracks that contain them, and are independent of automation envelopes." |

**Not stated by the manual (unverified; decisions below are ours and are called out in the final report):**

1. What the audio under the overlap is. The "hidden under the other clip" sentence implies each clip plays its own source material past its edge during the crossfade. We use the source material that the clip's trim already hides: the outgoing clip plays on past its end into its source, the incoming clip plays from before its start (source before `bufferOffsetSec`).
2. Whether the two curves are amplitude-complementary (gain_out + gain_in = 1) or equal-power. We use amplitude-complementary: it is the only law where crossfading two halves of one file reproduces the file exactly, which gives the "no click" render check. The slope handle shapes both curves as one.
3. What happens when the clips move apart. The manual is silent. Our rule is in section 2.4.
4. Whether a crossfade can exceed the hidden source. We clamp to what exists and show the limit (dotted line, as the manual's limit indicator). With no hidden source on a side, that side's length is 0.

## 2. Data model

### 2.1 Today

- `ClipFades` (`packages/timeline-core/src/clip-fades.ts`): `fadeInStartSec, fadeInSec, fadeOutSec, fadeOutEndSec, fadeInCurve, fadeOutCurve, fadeInCurvePosition, fadeOutCurvePosition`, all in seconds from the clip's own start (fade out: seconds before the clip end), clamped inside `[0, duration]`. Gain is a quadratic Bezier per side (`fadeGainAtClipTime`).
- Stored on `clip.fades`: Convex `clipFadesValidator` (`convex/validators.ts`) on `clips.fades` (`convex/schema.ts:62`), local repository, undo history, control catalog (`clip.fades.set`, `clipFadesSnapshotSchema` in `packages/control/src/primitives.ts`, strict), export snapshot (`src/lib/export/timeline-export-snapshot.ts`), freeze fingerprint (hashes `fades`).
- Every engine path already consumes fades as **absolute frames plus curve parameters**: `projectClip` in `packages/audio-engine/src/portable-clip-projector.ts:229-236` emits `fadeIn/OutStart/EndFrame` (signed i64 in the worklet host and the native wire) and `fadeIn/OutCurve(+Position)`. The core evaluates them per frame (`native/audio-core/src/audio_core_sources.cpp:41-89`, the same Bezier as TS). `connectSourceWithClipGain` in `audio-scheduling.ts` is dead in production (only tests call `getClipFadeSchedulePlan`).
- Clips on a track never overlap (project invariant, ARR-30). Crossfades must not change that.

### 2.2 Decision: derive, no new entity

A crossfade is **a property of the incoming clip B**, stored in its `fades`, and derived into a pair of overlapping playback windows at projection time. One extra optional field:

```ts
ClipFades.crossfadeBeforeSec?: number  // present (>= 0) = B's fade-in is a crossfade with the abutting clip before it
```

- Crossfade region on the timeline: `[B.start - crossfadeBeforeSec, B.start + fadeInSec]`. `fadeInSec` is the part inside B (existing field), `crossfadeBeforeSec` the part inside the outgoing clip A. `fadeInCurve` / `fadeInCurvePosition` are the shared slope. `fadeInStartSec` must be 0 while `crossfadeBeforeSec` is present.
- A's side is **not stored**. While the crossfade is active, A's fade-out is derived: start frame = region start, end frame = region end, curve = `-fadeInCurve`, same position. Check against the core formulas: with `p` the position and `c` the curve, the fade-in control gain is `p + (1-p)c`, and the fade-out control gain with curve `-c` is `(1-p)(1-c)`, which is `1 - (p + (1-p)c)`; the closed-form parameter `t(u)` depends only on `p` and `u`. So `gain_out = 1 - gain_in` at every frame, in TS and in C++. The same holds for `c < 0`.
- A's stored fade-out is ignored while the crossfade is active and comes back when it stops being active.
- Why on B only: a single clip write (`clips.setFades` on B) covers local, Convex, undo, redo, reload, the control catalog and recovery. A pair of mirrored fields on both clips would need an atomic two-clip operation in every layer and could disagree.
- Old clients and engines read B as a plain fade-in of length `fadeInSec` (the new field is ignored), which is click-free. No schema migration, no version bump of the fade shape; the control snapshot, recovery schema and persisted-history fixture get one optional field (check `src/lib/undo/history-format.fixture.json` and the history format version rules before editing).

### 2.3 When a crossfade is active (pure rule, one function)

New `packages/timeline-core/src/clip-crossfades.ts`:

`resolveTrackCrossfades(clips, bufferDurations, projectBpm): CrossfadeResolution` returns, per track, the active crossfades and, per clip id, its **playback window**.

A crossfade on B is active iff all hold:
1. B is audio, `crossfadeBeforeSec` is defined.
2. The clip immediately before B on the same track is audio and abuts: `|A.end - B.start| < 0.5 / sampleRate` (the same tolerance the placement code uses; check `clip-placement.ts` while implementing).
3. Hidden source exists. Pre-roll available on B = `bufferOffsetSec / sourceSecondsPerTimelineSecond` if `leftPadSec == 0`, else 0. Tail available on A = `(bufferDuration - A.sourceEnd) / sourceSecondsPerTimelineSecond`. Both come from `getAudioClipTimeMap` (`audio-clip-time-map.ts`), which is the single place that knows warp, left pad and buffer offset. The effective lengths are `a = min(crossfadeBeforeSec, preRollAvail)` and `x = min(fadeInSec, tailAvail, B.duration)`. A region with `a + x <= 0` is not active.
4. The region does not overlap the neighbouring fades (manual: fades cannot overlap): `a <= A.duration - A's own incoming crossfade end`, and `x <= B.duration - B's own fade-out start`. Clamp, never reject.

Playback windows (derived copies, never persisted): A' = A with `duration += x` and its fade-out replaced by the derived one; B' = B with `startSec -= a`, `duration += a`, `bufferOffsetSec -= a * sourceSecondsPerTimelineSecond`, and the fade-in frames unchanged. The event for A' and B' overlap in time; the core and the worklet host already mix every event independently (they are separate sample sources), so nothing in the DSP changes.

Inactive (clips moved apart, neighbour deleted, source ran out): B renders as a plain clip with a normal fade-in `[0, fadeInSec]`, A with its own fade-out. Nothing is rewritten by the engines.

### 2.4 When clips move apart

Decision (unverified against Live, the manual is silent): the stored field stays but the crossfade is inactive (above), so undo of the move re-activates it exactly and nothing needs a second write. To stop a stale field re-activating when B is later dropped next to a different clip, every B-side write that changes B's start or trims B's left edge drops `crossfadeBeforeSec` in the same write: `transformClipFadesForDuration` (left trim) and `clipFadesForFragment` (split: the right fragment starts inside the source) are the two existing helpers that already rewrite fades on those operations; `clips.moveMany` / the drag commit use the same helper through the existing move commit. A's right edge changing (trim of the outgoing clip) cannot be cleaned eagerly without writing B; there the crossfade just goes inactive and a re-abut re-activates it. This residual case goes in the final report as a known behaviour, not hidden.

## 3. Sample accuracy and one result in every engine

- One resolver (`clip-crossfades.ts`) is the only place that decides active/inactive, the clamped lengths and the playback windows. Every consumer calls it; none re-derives.
- Region start and end frames are computed once from the same seconds with the same `frameAt` (`portable-clip-projector.ts`), then used for **both** events: the fade-in end/start and the derived fade-out end/start are the same two integers. Curves are `c` and `-c` with the same position. So `gain_out + gain_in = 1` per frame in float32 within one ULP, and a clip split in two and re-joined with a crossfade reproduces the file.
- Browser playback (portable wasm worklet) and native desktop playback both get events from the same `projectPortableClipEvents` (`native-schedule-coordinator.ts` and `portable-session-sources.ts` call it); export and freeze/bounce go through `portable-export-snapshot.ts` and `portable-session-compiler.ts`, which also call it. Applying the resolver inside `projectPortableClipEvents` (before its per-clip loop at line ~361) therefore makes all four identical. No C++ or worklet change is needed because the fade frames are already signed absolute frames and the events already overlap.
- Mid-range starts (`emitterFor`, transport started inside the region): the existing `emitterFor` logic advances each event's source cursor; both events are clipped by the same rule, so a start inside the crossfade is correct. Covered by a test.
- Warped clips: the pre-roll and tail are converted with the time map's `sourceSecondsPerTimelineSecond`; marker-stretch clips and pre-rendered Stretch assets (`preparedStretchAssets`) are checked in the resolver: if the prepared asset does not cover the extended window the crossfade is inactive for that pair and the projector reports nothing new (same as a plain clip). To be confirmed in phase 2; if stretch coverage cannot be guaranteed the fallback is "inactive", never a wrong render.
- Waveform drawing (`useClipWaveformViewModel`, `retained-waveform`, `audio-waveform-layout`) keeps drawing each clip's own range. Only the fade shading uses the derived curves.

## 4. Files to change, by layer

**Model / core logic (`packages/timeline-core`)**
- `src/clip-fades.ts`: add `crossfadeBeforeSec` to `ClipFades` / `NormalizedClipFades` handling (`normalizeClipFades` clamps it to `>= 0` and zeroes `fadeInStartSec` when present; `clipFadesEqual`; `transformClipFadesForDuration` and `clipFadesForFragment` drop it as described in 2.4).
- `src/clip-crossfades.ts` (new): the resolver and the pure "plan a crossfade from a range / from a handle drag" helpers (clamping to available source).
- `src/types.ts`: no change expected (`Clip.fades` is `ClipFades`).

**Engines (`packages/audio-engine`, `packages/audio-core-contract`, `native`, `public/audio-worklets`)**
- `portable-clip-projector.ts`: call the resolver and project playback windows with derived fades. No new event fields, so `audio-core-contract`, `audio_core_*`, `daw-portable-audio-core-host-v2.js` and the native wire stay unchanged (verify by running the existing wire/parity tests, not by assumption).
- `portable-export-snapshot.ts` (and `src/lib/export/timeline-export-snapshot.ts`): carry `crossfadeBeforeSec` through the explicit field list at lines 123-131 and give the projector the buffer durations it needs.
- `audio-scheduling.ts`: dead `connectSourceWithClipGain`/`getClipFadeSchedulePlan` are left alone (no production caller); not touched.

**Persistence and cloud**
- `convex/validators.ts` (`clipFadesValidator`: optional `crossfadeBeforeSec`), `convex/clips.ts` (all `normalizeClipFades` call sites are shared code, so the new field flows through; `setFades` at 1295 needs no change), `convex/clipSectionEdit.ts`, `convex/trackFlatten.ts` and `convex/controlRecovery.ts` only if they copy fades field by field (verify).
- `packages/shared/src/shared-timeline-operations.ts` (`SharedClipFades`, sanitizer at ~316-330 keeps/validates the new field), `api/timeline-operation-executor.ts` (passes fades through).
- Local: `src/lib/timeline-repository` already stores `fades` whole; `src/lib/timeline-clone.ts`, `clip-create.ts` copy fades.
- Undo: `src/lib/undo/builders` (`buildClipFadesHistoryEntry`), `history-model.ts`, `history-persistence.ts` (`persistHistoryClipFadesOrThrow`) already carry the whole `fades`. One crossfade edit is one `clips.setFades` on B, so it is one undo step. Add a fixture entry for the new field to `history-format.fixture.json` / its test.
- Control platform: `packages/control/src/primitives.ts` (`clipFadesSnapshotSchema`, strict, add optional field), `recovery.ts`, `snapshots.ts`, `packages/control-core/src/planner.ts` (`clip.fades.set` normalizes through the shared helper; nothing new, no convenience action, per AGENTS.md), `projection.ts:68-76`, `local-control/*` copy fades whole, `track-freeze-fingerprint.ts` hashes `fades` (so a crossfade edit invalidates a freeze, which is correct because the audio changes), `docs/control-platform.md` gets one line, and the skills in `.factory/skills` that list the fades schema.
- Frozen tracks: `frozen-edit-guard.ts` already treats fades as locked; crossfade commands go through the same guard (`kind: 'clip-setting', setting: 'fades'`) so a frozen track refuses with the existing reason.

**Timeline UI (`src/components/timeline`, `src/hooks`)**
- `ClipFadeOverlay.tsx`, `clip-fade-interaction.ts`: the handle drag gets the track-neighbour context (abutting clip and available source). Dragging the Fade Out End handle of A to the right past A's end, or the Fade In Start handle of B to the left past B's start, switches the draft to a crossfade draft (limit line shown while dragging). The commit goes to B. Delete on a selected crossfade handle clears `crossfadeBeforeSec` and `fadeInSec` and the crossfade is gone; A's own fade-out returns.
- New `CrossfadeOverlay.tsx` (one component, per active crossfade, drawn above both clips across `[T-a, T+x]`): two crossing curves from the resolver gains, darker tint, diamond slope handle, and the two end handles. A's fade-out overlay and B's fade-in overlay are hidden while a crossfade is active so handles are not duplicated. Keyboard and aria follow `ClipFadeOverlay` (aria-labelled handles, arrows step by `fadeKeyboardStepSec`).
- `ClipComponent.tsx`: pass the derived curve to the fade shade (`createFadeFrameScale`, lines 121-135, 537-565).
- `src/components/Timeline.tsx` (`commitClipFades` at ~1475): reuse the same optimistic-commit + `buildClipFadesHistoryEntry` flow for the B write; add `onCommitCrossfade` only if the signature differs.
- Command: `src/hooks/useTimelineKeyboard.ts` (new `create-fade` command next to `consolidate` at ~253, matched on `event.code === 'KeyF'` with the platform's primary modifier + Alt; Option+F types "ƒ" on Mac so `key` is not usable), `src/hooks/user-commands.ts`, `src/components/dashboard/shortcut-registry.ts`, `src/components/timeline/menus/edit-menu.tsx` ("Create Fade/Crossfade", with the refusal reason in the label like Consolidate), `src/hooks/useDesktopApplicationMenu.ts` and the desktop menu (`apps/desktop`).
- Behaviour of the command on the active time selection: range spanning a border between two abutting audio clips = crossfade over exactly the selected span (`a = T - rangeStart`, `x = rangeEnd - T`, clamped; refused with a reason if the clamp leaves 0); range containing only a clip's start or end = Create Fade In / Out of that length (the manual's single-edge case, ARR-19/20 family); anything else is disabled with a reason. The command is a pure planner in `clip-crossfades.ts` plus one commit through the existing fades path.
- Hit areas: the fades overlay mounts handles only on hover/selection (`revealed`); the crossfade overlay follows the same rule.

## 5. Undo, persistence, cloud

- Every user action (drag release, shortcut, Delete, slope/handle edit, keyboard step) is one `clips.setFades` on B and one history entry (`buildClipFadesHistoryEntry` with `from`/`to` fades). Undo and redo restore the exact stored fades, so the crossfade, its curve and its limits come back.
- Local: written through the local repository `updateClip`; cloud: `publishSharedTimelineOperation('clips.setFades')`, same as a plain fade (`timeline-clip-write-adapter.ts:68,150`). Reload re-reads `fades` including the new field; the resolver recomputes everything else.
- Reload, undo and redo, cloud and local, are separate steps in the E2E tests (section 7).

## 6. Implementation order (phase 2)

1. Failing E2E tests first (section 7), run and recorded in `/tmp/crossfades/before-*.log`.
2. `clip-fades.ts` field + `clip-crossfades.ts` resolver, with their unit-level failure list written before the code (AGENTS: list ways it can fail first).
3. Projector + export snapshot; render test goes green.
4. Persistence layers (Convex, shared ops, control schemas, history fixture).
5. UI: overlay, drag creation, Delete, command + menu + shortcut registry.
6. Validation: lint, typecheck against the baseline count, touched unit tests, new browser tests, and range-edit-semantics, time-selection-editing, time-selection-replace, clip-body-selection, useClipResize, useClipDrag. Native: `audio_core_test` is expected untouched; run it if the native toolchain is available, otherwise state it was not run.

## 7. E2E tests

Browser tests follow `time-selection-editing.browser-runtime.tsx` / `.browser.test.ts` and the rig in `time-selection-editing-rig.ts` (`onPlatform('mac' | 'windows', ...)`, `drag`, `settle` condition waits; no fixed sleeps in new code). New files:

- `src/components/timeline/crossfade.browser-runtime.tsx` + `crossfade.browser.test.ts`
  1. Two abutting audio clips from one split file. Drag A's Fade Out End handle over B: a crossfade appears (overlay with two curves and a diamond), B's stored `fades.crossfadeBeforeSec/fadeInSec` set, clips still abut and do not overlap. Fails on current code (handle clamps to A's end).
  2. Drag B's Fade In Start handle left over A: same.
  3. Slope handle drag changes `fadeInCurve` and both drawn curves; Delete on a selected crossfade handle removes the crossfade and A's own fade-out is back.
  4. Time selection spanning the border, then the shortcut: Mac (`metaKey+altKey`, `code: 'KeyF'`) and Windows (`ctrlKey+altKey`). A single-edge range creates a plain fade in/out. Selection with no border: command disabled with a reason in the Edit menu.
  5. Limit: source with no hidden material on one side clamps that side to 0 and shows the limit line; a crossfade with no source at all is refused.
  6. Each of 1-4: Undo is one step and restores the exact prior fades, Redo reapplies, and after reload (reopen the project) the crossfade is still there. Run for a local project and a cloud (Convex) project fixture; reuse whichever helper the existing browser runtimes use to open each (find it first, phase 2 step 1).
  7. Move B away: crossfade is no longer drawn, no overlap, B plays a plain fade-in; Undo re-forms it.
  8. Frozen track refuses the edit with the existing locked-clip-setting reason.
- **Audio render check** (`packages/audio-engine/src/portable-crossfade-render.test.ts`, run with the real wasm core like `portable-wasm-host.test.ts` / `portable-export-worker.test.ts`): a 1 kHz sine (and a DC 0.5 file) split into A and B at T; with a 50 ms crossfade (a = x = 25 ms; also a case with a = 0 and one with x = 0, and a warped clip) render the export range. Assertions: (a) inside the region `out[n]` equals the unsplit file within 1e-6 (since `gain_out + gain_in = 1` and both read the same samples); (b) the DC case sums to 0.5 within 1e-6 at every frame including the boundary frames; (c) maximum adjacent-sample difference across `[T - a - 2, T + x + 2]` is no greater than the source's own maximum, i.e. no click; (d) outside the region output is identical to the same render with no crossfade; (e) a start range beginning inside the region gives the same samples as the full render. The same check runs through the browser worklet host (`apps/desktop/portable-wasm-worklet-fixture.mjs` pattern) and compares to the offline export frame by frame, and the native engine path via the native-host wire tests (`native-host-wire.test.ts`, schedule coordinator events are asserted equal to the projector's). A native C++ test is added only if a TS-side assertion cannot cover it.
- Unit tests only for the resolver's failure list (written before the code): non-abutting, gap of one frame, no hidden source on each side, a = 0 / x = 0, two crossfades in one clip that would overlap, warped clip, MIDI neighbour, zero-length. Each is a table of inputs to the pure function; the E2E tests above are the behaviour evidence.

## 8. Risks and open points for review

- The non-stated Ableton behaviours in section 1 (hidden-source use, complementary law, move-apart rule).
- The residual stale-crossfade case in 2.4 when only A's right edge changes.
- Stretch (`preparedStretchAssets`) coverage of the extended window; fallback is "inactive".
- The control snapshot and recovery schemas are V1/V2 compatibility contracts: one optional field is added; the exact compatibility rule in `docs/control-platform.md` is read before editing in phase 2.
- Create menu: the app has an Edit menu but no Create menu; the command goes in the Edit menu next to Consolidate unless the parent wants a new menu.
