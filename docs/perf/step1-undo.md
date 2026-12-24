# Step 1: Undo fixes

Branch `fix-undo-identity`, base `fc8302aa5`. Measured on the Mac on 2026-12-24. Not measured on Windows.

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

A failed save releases the hold. A save that never settles (for example an offline cloud mutation) still holds Undo within its own project.

Not verified: a save flushed during a project switch may register with the new project; later history updates from the shared outbox do not go through `trackEdit`.

## Cloud projects

Cloud clips still get a new id when restored. They keep their history name (`historyRef`, already in the schema), and recoveries and history steps resolve by it. Cloud behaviour is covered by the Convex tests only. No cloud project was opened in a browser.

## Saved history and older builds

- The history entry format is unchanged.
- A recovery stored by base with whole automation envelopes still restores (test `a recovery stored with whole envelopes still restores`).
- New range recoveries store only the changed automation points. From reading the schema, base rejects such a payload (`packages/control/src/recovery.ts`), so an older build cannot restore a range edit with automation made by this branch. Not tried with an older build.
- Local range pieces now have ids like `clip:range:<digest>`. They keep the `clip:` prefix.

## Evidence

### Browser (Helium, production builds, local project)

Lid open before and after each run. Screenshots are in `/tmp/s1c-evidence/` (copied to `~/perf-interactions-results/step1/undo/screenshots/`), the driver and projects in `~/perf-interactions-results/step1/undo/`.

| Scenario | Base | Branch |
| --- | --- | --- |
| Bug 4 | Second Undo says "Undo failed"; track `a` stays cut | Original clips come back |
| Bug 5 | Second Redo leaves the deleted clip | Clip stays deleted |
| Bug 6, Undo 0 ms after duplicate | Undo gives the wrong clips | Previous state comes back |
| Bug 6, 8 and 30 ms | Passed in the two final runs (an earlier script with a different drag gesture saw "Undo failed") | Passed |
| Bug 6, 100 ms | Passed | Passed |

In the last run of each side, what was drawn matched what a reload showed, for every scenario.

### Tests (before and after the last fix)

- Edit model (Tear) before the reload fix: 4,448 runs, 41,992 steps, seeds 401, 917 and 2718 (max 16 steps), no counterexample.
- Suites on the final code, browser tests excluded: 7,279 pass, 0 fail, 7 skip. Base: 7,160 pass, 87 fail, 7 skip. All 87 are `packages/audio-engine` tests that lack a wasm build on the base copy. No base test name is missing; 32 are new.
- `bun run lint`: `Found 0 warnings and 0 errors.`
- `bun run typecheck`: `no new errors (96 known in tsc-baseline.txt)`.

## Numbers

**None.** The timing run did not finish. The lid closed during it at 13:10 and the Mac slept, so it was discarded.

Still to do, so this branch is not ready to merge:

- Undo, Redo and edit timings at 6 and 30 tracks, base against branch, at least 3 alternating runs each.
- The browser check of five quick Undo and Redo presses (part of the timing run).
- Memory after repeated use.
- `bun run test:models` after the last changes.

The timing mode is `bun tools/performance/s1i-undo.ts time <dist> t6.dawproject 6 <out.json>` from a `perf-interactions` checkout. It has never completed a run, so treat it as untested.

## Certification records

No certification record was edited. `tools/certification/` (`expectations.json`, `manifest-7a.json`, some `rebases/*.json`) and `tools/acceptance/dv01-boundary-witnesses.ts` and `packaged-r27-regressions.ts` name files this branch changes, among them `Timeline.tsx`, the effects panel state files and several hooks. Which records need a new entry is not checked.
