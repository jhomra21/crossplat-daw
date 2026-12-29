# Tear trial, 2026-12-23

We tried [Tear](https://github.com/anomalyco/tear) 0.4.0 (`@anomaly/tear`) on playback and on editing/undo. Branch `tear-models`, based on `release-fixes` at `fc8302aa5`. No app code changed.

## Bottom line

- Tear works on this codebase and found 6 new bugs: 3 in playback and 3 in editing/undo.
- Of 5 playback problems we already knew about, it found 2 on general rules, a third after we aimed it, and did not reach the other 2.
- Recommendation: **adopt it narrowly**, for the transport and for undo history. Run `bun run test:models` when you touch either one. Do not make it a general test tool or add it to `bun run ci` yet.
- Cost: one dev dependency (about 11 MB installed), about 1,250 lines of models and fakes to keep up to date, and 57 s per run.

## Run it

```sh
bun run test:models
```

It passes today (600 playback runs, 300 editing runs, 57 s). Known bugs are marked with Tear's `knownBug`, so a pass means "nothing new". The output lists how often each was hit.

Every replay below is this command with a file, a test name and a token:

```sh
VITE_CONVEX_URL=https://fixture.convex.cloud node_modules/.bin/tear test tools/tear/<file>.tear.ts --test <playback|edits> --conditions browser --masks run --replay <token>
```

`--masks run` makes a known bug fail again. Each token below reproduced its failure with `--twice`.

## Calibration: the playback bugs we already knew

| Known problem | Result | Token |
|---|---|---|
| Cause 1: a refresh sends pages that were released meanwhile (playback stops) | **Found by the general rules** | `tpbt1_VFBCVAEBsxiADk5zZUMEAAARAAAAAAALEQAAAAAADxEAAAAAAAwRAAAAAAkbzzE` |
| Cause 1b: a refresh evicts a page it just loaded | **Only after aiming.** The model needed a 220 s file where each track reads its own stretch, so that three tracks overflow the 128 page slots. It showed up as a refused seek. | `tpbt1_VFBCVAEB_WghzCamcPsFAAARAAAAAAAQEQAAAAAAAhEAAAAAAAMRAAAAAAALEQAAAAD1AePz` |
| Bug 3: a mute drops a pending Play | **Found by the general rules**, in a variant: Play, Stop, mute before the stop settles, Play. The original happens while Stretch audio renders. The cause in the code is the same. | `tpbt1_VFBCVAEBtjhwyE3NzwwGAAARAAAAAAABEQAAAAAACREAAAAAAAYRAAAAAAAAEQAAAAAAEBEAAAAAEsp2_A` |
| Cause 2: the first Play renders every Stretch clip before any sound | **Not reached.** The model has no Stretch clips, and no rule measures how long anything takes. | none |
| 30 tracks: `could not fit the pinned page horizon` | **Not reached.** The model has 3 tracks. | none |

The playback model's list of failure modes was written into the file after its rules were designed, not before.

## New playback bugs

Each was replayed, then traced in the code. `release-fixes` line numbers. For master (`ccec02020`), I checked that the same code is there by reading it. I did not run the models on master.

### 1. Pause is ignored while an earlier pause is still finishing

- You notice: you press Stop, Play, then Pause quickly, and it keeps playing.
- Steps: play, let it start, stop, play, pause.
- Cause: `src/hooks/useTimelinePlayback.ts:1041`, `handlePause` returns early while another pause is pending, so the newer Play survives. Master has the same code.
- Token: `tpbt1_VFBCVAEBRg-F6q506EMGAAARAAAAAAALEQAAAAAAAREAAAAAAAARAAAAAAACEQAAAAAAEBEAAAAAob5pgg`

### 2. A mute made just before Play is shown but not heard

- You notice: the track shows as muted and you still hear it.
- Steps: play, stop, mute a track, then Pause and Play quickly.
- Cause: Play interrupts the adoption of the mute, and `useTimelinePlayback.ts:393` and `:736` still record the last compiled fingerprint as applied, so nothing sends the mute again. Master has these lines.
- Token: `tpbt1_VFBCVAEB3rQZPgQvYkYIAAARAAAAAAABEQAAAAAACxEAAAAAAAYRAAAAAAACEQAAAAAAABEAAAAAAAQRAAAAAAAQEQAAAADZswd6`

### 3. Playback starts again by itself after Pause

- You notice: you seek while playing, press Pause, then mute a track, and it starts playing.
- Steps: play, seek, pause, mute.
- Cause: `useTimelinePlayback.ts:1312-1324`. A refused seek rebuilds with `resumePlayback: true` and checks only for a newer seek, not for a newer Play/Pause. The native path does check. Master has the same code.
- One-line check: comparing the transport intent token there made the replay pass. I reverted it.
- Token: `tpbt1_VFBCVAEB_gQwrmOqWhkHAAARAAAAAAALEQAAAAAADxEAAAAAAAMRAAAAAAACEQAAAAAABhEAAAAAABARAAAAANWJ4e4`

## New editing and undo bugs

Test project: track `a` has MIDI clips at 0-2, 2-4 and 5-7 s. Track `b` has clips at 1-3, 3-5 and 6-8 s.

### 4. Undo gets stuck after an earlier undo restored a clip

- You notice: the second Undo says "The project changed after this step, so it can't be undone", and you cannot get further back.
- Steps: on `a`, select 1-3 s and delete. Select 1-3 s again and Duplicate. Undo twice.
- Cause: `packages/control-core/src/planner.ts:1737`. Restoring a deleted clip gives it a new id (`recovery:clip:...`), but the older history step still expects the old one. Master has the same line.
- Replay (`edits`): `tpbt1_VFBCVAEB9TQ9MPPtVj0DAABNAAAAAAAGTQAAAAAAK00AAAAA3ThzCw`
- This is the most common one: it was hit in 35 of 300 runs.

### 5. Redo brings back a clip you deleted

- You notice: after undoing and redoing, a clip you had deleted is there again, with no error.
- Steps: on `b`, move the range 2-3 s to 0. Delete the second clip on `b`. Undo twice, redo twice.
- Cause: redoing the move gives the piece a new id, and `src/lib/undo/exec.ts:698` redoes the delete using the id recorded during undo. It matches nothing and says nothing. Master has the same line.
- Replay (`edits`): `tpbt1_VFBCVAEBnfbjLk0ZFqUDABBNAAAAAAAdTQAAAAAAK00AAAAAe6TloQ`

### 6. Undo while a clip edit is still saving can stack two clips

- You notice: two clips on top of each other on one track.
- Steps: move 4-8 s on both tracks to 0. Move 1-2 s on both tracks to 3. Select 2-3 s on `b`, Duplicate, and Undo before it has saved.
- Cause: the history can make Undo wait for a saving edit (`useTimelineHistory.ts:299`, `trackEdit`), but clip actions never use it. `Timeline.tsx` gives it to the mixer, resize, rename, locators and others, not to `useTimelineClipActions`. Master is the same.
- Replay (`edits`): `tpbt1_VFBCVAEB0oKykexdCCkDABZNAAAAAAATTQAAAAAAMk0AAAAA7Lfbjw`
- **Not checked in the real app.** Keyboard Undo calls the same handler, so it should be reachable, but the save is fast locally and you would have to press Undo very quickly. Hit in 1 of 300 runs.

## What the models cover

- Playback (`tools/tear/playback.tear.ts`): the whole real `useTimelinePlayback` hook with the real controller, reconciliation and worklet session classes. Faked: the worklet's message port, AudioContext, fetch, wasm compile, digest, frame clock and audio file reader. `fake-worklet.ts` is a simplified copy of the worklet's and C++ core's rules.
- Editing (`tools/tear/edits.tear.ts`): the real clip actions, range delete/duplicate/move, insert and delete time, split, automation writes, track delete, undo history and local control service over fake IndexedDB.
- Planted bugs, both reverted:
  - Stop and Pause no longer cancelling a pending Play: the playback model caught it in 13 runs.
  - Split no longer adding an undo step: the editing model caught it on its 3rd run.

**Not covered in editing:** dragging clips with the pointer, the resize/trim handles, and cloud projects. "Trim" is only exercised by range delete cutting into clips.

## Runs and times

| Run | Result | Time |
|---|---|---|
| `bun run test:models` | 600/600 (13,695 steps) and 300/300 (2,331 steps), known bugs masked | 57 s together |
| Playback, known bugs unmasked, 1,500 runs × seeds 1 and 2 | 2,560/3,000, 68,937 steps | not timed separately |
| Editing, known bugs unmasked, 600 runs | 522/600, 4,665 steps | 1 m 14 s |

Lint: 0 errors. Typecheck: no new errors (96 known). `bun run ci` was not run.

## Failures that were my mistakes, not app bugs

Playback: the fake `fetch` was installed before Tear installed its own; test clips were not marked ready, so the hook held edits; the loop rule compared raw loop frames with arrangement time; the "wait until quiet" step was first too short and then moved engine time without delivering messages.

Editing: history callbacks left as stubs broke track-delete undo; history had no `notify`; insert and delete time return before saving, so the model checked too early (and my first wait ended early when another edit finished); "unwind" redid more steps than it had undone; a refused Undo during another edit was counted as an error.

## What Tear cannot reach

- Real audio: timing, glitches, dropouts, how anything sounds.
- The C++ core and the real worklet. The fake can drift from them, and a bug inside them is invisible.
- Rendering and pointer input in the UI.
- Speed. It finds wrong order and wrong state, not slowness.

Things to know when writing models here:

- `tear test` picks Solid's server build by default and effects never run. Pass `--conditions browser`. The `~` alias and `@daw-browser/*` packages resolve without help.
- Tear installs its own `fetch` after modules load, so browser stubs belong in `open`.
- Existing helpers that use `bun:test` cannot run under Tear.
- A `knownBug` mask is only as narrow as its condition. The conditions for bugs 3, 5 and 6 are approximate, so they could hide another bug with the same symptom. Remove each mask when its bug is fixed.

## Would Tear's Rust or browser hosts help?

From Tear's docs; neither was tried.

- **Rust host: no.** The repo has no Rust code. The native core is C++, and Tear ships no C++ helper.
- **Browser host: maybe later, for undo and editing.** It drives the real page in headless Chromium with a controlled clock, which would settle whether bug 6 happens in the real UI. It is a separate package (`@anomaly/tear-browser`). Its docs indicate audio worklets still run on a real thread, so it would not make playback timing deterministic. Whether our IndexedDB and OPFS use behaves under it is unknown.

## Where to use it

Worth it where the bug is about **order**: transport buttons, edits arriving while something loads, undo and redo. That is where all six new bugs were.

Not worth it for pure functions, layout or audio quality.

The main upkeep is `fake-worklet.ts`: a change to the worklet's messages needs the same change there. Tear is at 0.4.0, so expect its API to move and keep the version pinned.
