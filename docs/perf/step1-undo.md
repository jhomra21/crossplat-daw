# Step 1: Undo fixes

Branch `fix-undo-identity`, base `fc8302aa5`. Measured on the Mac on 2026-12-24 and 2026-12-27. Not measured on Windows.

## Causes and fixes

| Finding | Cause | Fix |
| --- | --- | --- |
| 4. Undo stuck after a restored clip got a new id | A recovery restore planned the clip under a new id (`packages/control-core/src/planner.ts`), and older history steps still named the old one | Local restore keeps the old id (`src/lib/local-control/local-control-execution.ts:293`, `:721`). Range pieces are named after their content (`:598`). Cloud clips keep their history name, and a recovery finds them by it (`convex/controlRecovery.ts:800`) |
| 5. Redo brought back a deleted clip | Redo delete used the id recorded at undo time (`src/lib/undo/exec.ts`) | Redo resolves the current id from the history name (`exec.ts:698`). A redone delete that matches nothing fails |
| 6. Undo pressed while an edit was saving stacked clips | Clip, automation, track, effect, instrument and MIDI saves did not register with Undo | Every such save goes through `trackEdit` (`src/hooks/useTimelineHistory.ts:306`) |
| Tear seed 101 | Same cause as 6, for automation saves | As 6 |
| Tear seed 202 | A split of a clip that was deleted while the split was planned threw an unhandled error | The split is refused with a notice (`splitRefusals`, `packages/timeline-core/src/split-clip.ts`) |
| Undo held in another project | Pending saves were one set for the whole hook, which stays mounted across project switches | One set per project (`useTimelineHistory.ts`, `pendingEdits`) |
| Duplicate freeze window entries | Each delete and undo on a frozen track appended another entry | `assignClipWindow` replaces the entry (`convex/trackFreezeGuards.ts:78`) |
| Extra clip drawn after Undo (found in the browser) | In a local project, a clip shown before the stored project reflected it stayed shown after a later step removed it | A reload from storage drops entries that were waiting when it began, except upload placeholders (`src/hooks/useTimelineProjectionState.ts:387`) |

The last one also exists on base. It does not change what is stored; a page reload removed the extra clip.

The five Tear replay tokens in `docs/testing/tear-trial-2026-12-23.md` (bugs 4, 5, 6, seeds 101 and 202) fail on an isolated base copy and pass on this branch. That seeds 101 and 202 are reachable by a user is inferred (a second key press while a save is in flight), not checked in a browser.

## Edit paths covered by `trackEdit`

Clip delete, duplicate, split, consolidate, insert MIDI; track delete; range paste, delete, duplicate, move and the time commands; clip drag, nudge and the clearing under a drop; resize; fades, warp, gain; audio import, drop and insert sample; track create, group, ungroup, reorder, colours; volume, pan and routing; rename, locators, tempo, MIDI mapping; freeze, bounce, refreeze, flatten; device delete, VST3 insert and remove, effect chain insert, instrument preset, browser device drop; effect, instrument and arpeggiator parameters; automation; MIDI editor notes; audio and MIDI recording.

Track duplicate runs inside the history queue. Track collapse and move to group push no history step.

A failed save releases the hold.

## Review fixes

| Problem | Fix |
| --- | --- |
| Undo also waited for, and then took back, edits started after it was pressed | It waits only for the saves pending at the press (`useTimelineHistory.ts`, `runHistoryAction`) |
| A save finishing after a project switch lost its Undo step | The step goes to the history of the project the entry names (`pushHistory`); callers that read the open project or its tracks after the save now capture them first |
| Insert sample and Add audio could land in the project opened meanwhile | They bind the project when called and stop if it is no longer open (`useTimelineClipImport.ts`) |
| Splitting a clip another client had deleted said "Actor cannot split this clip." | `clips.split` answers with the `gone` refusal (`convex/clips.ts`) |
| Cloud range edits and restores read every clip even when nothing needed it | Clips are read only to name new pieces, or when a stored id no longer exists (`convex/controlExecution.ts`, `convex/controlRecovery.ts`) |
| A range piece named `range:<digest>:2` was not found after it came back under a new id | The recovery stores the name (`createdClips[].name`, optional) |
| A cancelled or failed import or insertion deleted the track it had created, with the work the user had put on it | The track is deleted only while its stored row and its inserted devices are still what the operation created and nothing else is on it, compared in the transaction that deletes it (`removeCreatedTrack` in `timeline-track-creation-rollback.ts`; `deleteUnusedTrack` for local projects, `tracks.remove` with `unlessUsed` for cloud ones). Grouping, clip drags and recordings use the same check. A track an import or drop has to leave becomes its undo step |
| An instrument drop put its clip into the project opened while the instrument saved | Each drop is bound to the project and mounted generation it was made in (`create-timeline-device-drop.ts`) |
| Add MIDI clip had no undo step, and a drop took several | Add MIDI clip records its step. A drop is one step: on a new track one snapshot of that track (`track-duplicate`, an existing entry type), otherwise its devices and clip in one `section-edit` |
| A failed save escaped the drop | The drop handles it, the user is told once, and a drop that was taken back leaves no step |
| A restored track could play its effects in another order | The snapshot is sorted by the effects' order (`track-state-snapshot.ts`) |
| What the user did while a drop or import saved joined its step, or was deleted with its track by Undo | A drop or import reserves its place in its project's history when it starts (`reservePlace` in `undo/manager.ts`, `beginStep` in `useTimelineHistory.ts`) and fills it with what it wrote itself, or gives it up. Edits made meanwhile are steps above it |
| A drop that hung held back drops and Undo in other projects | Drops have no queue any more. The queue of samples inserted from the browser belongs to one opened project |
| A preset whose instrument failed left its arpeggiator without a step | Both saves are awaited, and what was saved is the step |
| Redo after a reload could put a new track at the top | The step stores the index the creation returned, not the place in a list that did not show the track yet |
| An arpeggiator from the panel button or the browser had no step | It records the same step as an inserted effect |
| The same file could not be picked again until its import ended, and a dismissed file picker stayed bound to its project | The input is emptied before the import runs, and its `cancel` event clears the project (`useTimelineClipImport.ts`) |

If edit A is slow, edit B is fast and both start before Undo, history holds them in the order they finished (B, then A), so the first Undo takes back A.

## Known limits

- An offline cloud save holds Undo in its project until it settles.
- An effect edit or cloud split already queued in the outbox gets its Undo step only when the server applies it.
- A local split checks the clip before its writes, not in one transaction (step 3 of the plan).
- While a drop or import saves, nothing of it is in the saved history. A project closed at that moment keeps what was stored, without a step for it.
- From reading the code, not reproduced: an effect parameter edit that saves after a project switch still gets no step (`create-timeline-effect-commit.ts` returns early).
- From reading the code, not reproduced: an edit that pushes its step at once and saves later (MIDI note, cloud volume or pan), made after Undo was pressed and while Undo is still waiting, is on top of the stack, so that Undo takes it back.
- A recovery with `createdClips[].name` is rejected by the strict schema of an older build.
- When Undo is pressed several times and another edit is saved before the queued presses run, a queued press takes back that newer edit. This also happens on the base; step 3 makes this short window smaller and should order edits.
- A sign-out or account change during a cloud save drops its undo step or puts it in the new account's history. This also happens on the base.
- An old recovery without piece names that contains two identical pieces refuses to restore if the second one's id changed.
- In a cloud project, a drop whose effect or instrument is only queued gets its step once the server has all of it; Undo pressed before that takes back the edit below. If the timeline is closed first, there is no step.
- In a cloud project, a clip that is only queued (a MIDI clip, an inserted sample or an uploaded file) has no undo step, and redo of a drop on a new track does not bring it back. A track created for a queued import has no step either.
- The cloud paths of drops are tested with a queued effect only, against a stub server.
- A track the user has changed stays without an undo step if the clip drag that made it was cancelled, or if its project closed while the track was being created.
- From reading the code, not tried: an older server rejects the `unlessUsed` argument, so an unused created track then stays.

## Cloud projects

Cloud clips still get a new id when restored. They keep their history name (`historyRef`, already in the schema), and recoveries and history steps resolve by it. Cloud behaviour is covered by the Convex tests only. No cloud project was opened in a browser.

## Saved history and older builds

- The history entry format is unchanged.
- A recovery stored by base with whole automation envelopes still restores (test `a recovery stored with whole envelopes still restores`).
- New range recoveries store only the changed automation points. From reading the schema, base rejects such a payload (`packages/control/src/recovery.ts`), so an older build cannot restore a range edit with automation made by this branch. Not tried with an older build.
- Local range pieces now have ids like `clip:range:<digest>`. They keep the `clip:` prefix.

## Evidence

Final code, 2026-12-27.

### Browser (Helium, production builds, local project)

Lid open, AC power, no sleep during any run. Screenshots, logs, the driver (`s1o-undo.ts`), both builds and every timing JSON are in `~/perf-interactions-results/step1/s1o/`.

| Scenario | Base | Branch |
| --- | --- | --- |
| Bug 4 | Second Undo says "Undo failed"; track `a` stays cut | Original clips come back |
| Bug 5 | Second Undo and Redo leave an extra clip | Matches each earlier state |
| Bug 6, Undo 0 ms after duplicate | Wrong clips | Previous state comes back |
| Bug 6, 8, 30 and 100 ms | Passed | Passed |
| Five edits, five quick Undo, five quick Redo | Passed | Passed |

On both sides, what was drawn matched what a reload showed, in every scenario.

### Tests

- Tear edit model, seeds 401, 917 and 2718, 8 minutes each: 1,802, 1,796 and 1,776 runs, no counterexample.
- The five replay tokens pass.
- `bun run test:models` passes (600 playback, 300 edit runs).
- Suites, browser tests excluded: 7,299 pass, 0 fail, 7 skip. Base: 7,160 pass, 87 fail, 7 skip (`packages/audio-engine` tests with no wasm build on the base copy). No base test name is missing; 52 are new.
- `bun run lint`: `Found 0 warnings and 0 errors.`
- `bun run typecheck`: `no new errors (96 known in tsc-baseline.txt)`.

### Drops and imports (later the same day)

- `create-timeline-device-drop.test.ts`: 29 tests. Ten of the twelve added last fail on `f16ae3253`; "two drops at once" and "an arpeggiator that saves after a copy opened" pass there too.
- `create-timeline-device-drop.queued.test.ts`: 4 tests with the real outbox and history. Not run on the older code, whose drop has another interface.
- `import-after-project-switch.test.ts`: audio, MIDI and sample imports with an effect or a clip of the user's on the new track, undone to the start and redone to the end against the stored rows. These 6 and the canceled import that keeps its track fail on `f16ae3253`.
- `timeline-track-creation-rollback.test.ts` and `convex/tracks.createdTrackRollback.test.ts`: every change that must keep a created track, on both backends.
- Browser, production build of `8cb325baf`, local project: adding an instrument track, dropping a Sampler on an instrument track and on empty space, and "Add MIDI clip" from the lane menu. Undo, reload, Redo, reload: tracks and their order, clips and device names matched in all 20 checks. On `f16ae3253`, Redo after a reload put the added track at the top. Driver, builds and screenshots: `~/perf-interactions-results/step1/s1q/`.
- After a reload, the page says "Playback stopped: the audio engine ran into a problem." The console shows a playback start that timed out. It happens on `f16ae3253` and on the build before the first drop fixes too. The cause was not looked into.
- Suites `src/components`, `src/hooks`, `src/lib`, `convex`: 4,674 pass, 0 fail, 6 skip. Lint, typecheck and `test:models` pass as above.
- `midi-file-import.browser.test.ts` and `timeline-import-recovery.browser.test.ts` were updated for the new file input call, but all 4 of their tests fail before reaching it (`window.midiImportResults is not a function` and the like). They fail with the same errors on `de060f487`, before these fixes.
- Speed and memory, 6 tracks, production builds of `f16ae3253` and `8cb325baf`: 3 runs per side in the order AB, BA, AB. Milliseconds, median of the per-run medians with their min and max. No run left a wrong state.

| Action | Measure | `f16ae3253` | `8cb325baf` |
| --- | --- | --- | --- |
| Move a clip, edit | saved | 149.0 (148.2-151.4) | 148.9 (148.7-151.4) |
| Move a clip, edit | worst frame | 42.2 (42.1-43.0) | 42.7 (42.4-42.8) |
| Move a clip, undo | screen | 40.1 (38.7-43.9) | 36.8 (35.5-37.6) |
| Move a clip, undo | saved | 152.2 (151.8-154.0) | 148.4 (148.0-148.4) |
| Move a clip, undo | worst frame | 37.7 (37.6-38.7) | 38.0 (37.8-38.0) |
| Move a clip, redo | screen | 135.4 (134.2-136.2) | 128.6 (124.0-129.5) |
| Move a clip, redo | saved | 164.7 (163.7-166.2) | 159.1 (154.0-160.3) |
| Move a clip, redo | worst frame | 37.1 (36.7-37.5) | 37.3 (37.1-37.3) |
| Delete a clip, edit | screen | 40.6 (38.9-46.1) | 43.1 (42.2-45.8) |
| Delete a clip, edit | saved | 43.5 (41.7-49.2) | 46.0 (44.9-48.7) |
| Delete a clip, edit | worst frame | 23.9 (23.1-26.3) | 24.6 (24.5-25.7) |
| Delete a clip, undo | screen | 39.8 (37.1-41.4) | 36.9 (34.1-38.4) |
| Delete a clip, undo | saved | 48.4 (45.5-52.0) | 45.6 (42.2-47.3) |
| Delete a clip, undo | worst frame | 32.3 (27.9-32.8) | 28.8 (27.8-31.3) |
| Delete a clip, redo | screen | 41.8 (39.0-44.4) | 40.5 (40.5-43.0) |
| Delete a clip, redo | saved | 44.0 (41.6-46.7) | 42.4 (42.4-45.3) |
| Delete a clip, redo | worst frame | 24.4 (22.2-24.4) | 25.2 (24.1-25.7) |
| Delete a range, edit | screen | 138.4 (127.9-147.1) | 145.0 (138.8-147.4) |
| Delete a range, edit | saved | 149.1 (137.9-158.0) | 155.9 (149.4-158.2) |
| Delete a range, edit | worst frame | 42.5 (42.1-42.7) | 42.6 (42.4-42.7) |
| Delete a range, undo | screen | 143.8 (135.5-146.5) | 140.6 (133.8-144.0) |
| Delete a range, undo | saved | 156.3 (147.5-158.2) | 152.1 (145.8-156.1) |
| Delete a range, undo | worst frame | 62.3 (61.6-62.4) | 62.5 (62.5-62.7) |
| Delete a range, redo | screen | 148.4 (137.1-150.0) | 147.5 (145.7-150.5) |
| Delete a range, redo | saved | 159.4 (148.7-160.8) | 158.7 (156.9-161.5) |
| Delete a range, redo | worst frame | 49.0 (49.0-49.5) | 49.1 (49.0-49.6) |
| Heap after 50 Undo/Redo pairs, MB | | 31.9 (31.9-31.9) | 31.9 (31.9-31.9) |

  No slowdown beyond the noise: where a median is higher on `8cb325baf`, the runs overlap, except the worst frame of undoing a range delete, which is 0.2 ms higher. Undo and Redo of a clip move were 3 to 7 ms faster in every run; nothing in the change explains that, so it is not claimed as an improvement. One range delete had a 72 ms long task on `8cb325baf`; both builds had one like it, of 69 ms, in Redo of a clip move. 30 tracks were not measured again. Raw data: `time-*.json` in the folder above. The numbers below are from before the drop and import fixes.

## Numbers

Milliseconds from the key press (pointer release for a move) to the first DOM change ("screen") and to the last committed IndexedDB write ("saved"). Median of the per-run medians, with their min and max. Each run measures five cycles after one warm-up cycle. 6 tracks: 6 runs per side, three base first and three branch first. 30 tracks: 3 runs per side, base first. A move is already drawn during the drag, so it has no "screen" time.

### Slower than base

At 6 tracks only. The difference shows in 5 of the 6 pairs; at 30 tracks it does not (move) or is within one outlier run (delete).

| 6 tracks | Base | Branch |
| --- | --- | --- |
| Clip move, Redo, screen | 117.5 (109-129) | 127.2 (108-135) |
| Clip move, Redo, saved | 148.9 (139-160) | 162.2 (142-172) |
| Clip delete, Redo, screen | 21.6 (20-40) | 26.3 (22-44) |
| Clip delete, Redo, saved | 23.9 (22-43) | 29.4 (24-46) |

Clip delete Undo saved is also higher by median (29.0 to 34.2), but the pairs go both ways. The cause is not profiled.

### All timings

| Screen / saved | 6 tracks base | 6 tracks branch | 30 tracks base | 30 tracks branch |
| --- | --- | --- | --- | --- |
| Clip move, edit | n/a / 160 (158-168) | n/a / 157 (149-161) | n/a / 600 (579-633) | n/a / 574 (535-574) |
| Clip move, Undo | 22 (20-47) / 147 (136-162) | 24 (23-42) / 144 (136-154) | 57 (53-58) / 523 (518-524) | 53 (52-76) / 511 (504-514) |
| Clip move, Redo | 118 (109-129) / 149 (139-160) | 127 (108-135) / 162 (142-172) | 455 (442-460) / 556 (541-558) | 441 (435-442) / 541 (530-547) |
| Clip delete, edit | 27 (25-51) / 29 (27-54) | 29 (25-45) / 32 (27-48) | 60 (57-61) / 65 (63-67) | 64 (61-80) / 70 (66-85) |
| Clip delete, Undo | 22 (18-41) / 29 (26-50) | 23 (19-37) / 34 (26-48) | 47 (47-49) / 64 (63-65) | 50 (47-67) / 68 (64-83) |
| Clip delete, Redo | 22 (20-40) / 24 (22-43) | 26 (22-44) / 29 (24-46) | 57 (55-57) / 62 (60-63) | 57 (54-83) / 62 (60-87) |
| Range delete, edit | 131 (123-153) / 142 (134-164) | 129 (118-142) / 142 (130-152) | 479 (468-480) / 517 (507-518) | 466 (456-474) / 506 (492-515) |
| Range delete, Undo | 147 (144-162) / 161 (157-174) | 130 (126-146) / 143 (139-158) | 467 (464-481) / 512 (506-522) | 441 (437-443) / 482 (475-484) |
| Range delete, Redo | 151 (142-168) / 163 (153-179) | 138 (135-152) / 150 (147-163) | 492 (487-507) / 534 (528-549) | 476 (468-517) / 515 (510-556) |

Heap after a forced collection, MB: 6 tracks 30.0 to 31.8 over 50 Undo/Redo pairs on base and 30.1 to 31.9 on the branch; 30 tracks 46.1 to 47.9 and 46.2 to 48.0. JavaScript in the build: 5,850,649 bytes on base, 5,855,013 on the branch (+4.4 kB; gzip +3.0 kB).

Not measured: CPU, load time, playback frame times during these edits, cloud projects, Windows.

## Certification records

No certification record was edited. `tools/certification/` (`expectations.json`, `manifest-7a.json`, some `rebases/*.json`) and `tools/acceptance/dv01-boundary-witnesses.ts` and `packaged-r27-regressions.ts` name files this branch changes, among them `Timeline.tsx`, the effects panel state files and several hooks. Which records need a new entry is not checked.
