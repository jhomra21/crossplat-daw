# Freezes while a clip is dragged

Measured on the Mac (Helium, 120 Hz display) on 2026-12-29 with the stress project `ladder-030` (34 tracks, 750 clips, 15,844 notes, 8,136 automation points), playing. Not measured on Windows, in the desktop app or in a cloud project. Before and after are **one run per side**, on production builds.

## The cause

Every grid step of a drag is an edit, and one edit kept the page busy for about 190 ms. The compile itself was the small part (window compile 7 ms, snapshot 12 ms). The rest worked out again what the edit had not changed. From CPU profiles, approximate ms per step; the lines overlap:

| Work | ms |
|---|---|
| four fingerprints of the compiled snapshot | 63 |
| four fingerprints of the desired state | 38 |
| resolving every track, mostly checking every note again | 14 |
| copying tracks and notes into the snapshot | 8 |
| copying all tracks for undo | 8 |
| reading and checking the stored effect and automation rows | 9 |
| reading every device again for the effects panel | 8 |

About half ran before the frame of the step, so sending the edit to the engine only on release would have left a freeze per step and the full freeze at the drop.

## The fix

What an edit left alone keeps its object, and work is kept with that object:

- A drag lays its drafts over the resolved tracks (`withDraftClips`) instead of resolving the project again.
- The fingerprints keep the text of a clip, its notes and an automation lane, and join the texts. The snapshot shares clips and lanes with the timeline instead of copying them.
- The stored rows are still read for every compile, so another tab's save is seen. They are checked and migrated again only when they differ from the last read (`createStoredRowsReader`).
- Undo copies the tracks when a step is replayed, not on every edit.
- The effects panel follows the tracks' ids and kinds, not their clips.

**This relies on one rule: resolved clips, their notes, automation envelopes and stored rows are replaced, never changed in place.** Changing one in place would play the old value. Cloud rows live in a store that is rewritten in place, so they are still read and copied every time.

## What is heard during a drag

The rule did not change: each grid step is sent to the engine, and the seam lies as far ahead as before (about 2,900 frames, 60 ms). Because a step is now done before the next one comes, more of them are heard: in the same drag along the track 14 positions were adopted instead of 7. Across tracks it was 4 on both sides.

Ableton's manual says that dragging a clip moves it to another song position or track ([Moving and Resizing Clips](https://www.ableton.com/en/manual/arrangement-view/)). It does not say when the audio follows. Live draws a ghost clip during the drag, which suggests that the move applies on release, but we found no source that says so. The behavior was therefore left as it was.

## Before and after

| | p50 | p95 | p99 | worst | over 8.3 ms | long tasks |
|---|---|---|---|---|---|---|
| along the track, before | 8.3 | 66.7 | 83.5 | 100.0 | 77 % | 14 |
| along the track, after | 8.3 | 10.2 | 16.7 | 24.2 | 76 % | 0 |
| across tracks, before | 8.3 | 10.2 | 83.3 | 83.5 | 71 % | 9 |
| across tracks, after | 8.3 | 9.9 | 10.4 | 25.1 | 74 % | 0 |
| playing, no drag, before | 8.3 | 9.1 | 10.2 | 10.4 | 75 % | 0 |
| playing, no drag, after | 8.3 | 9.4 | 10.2 | 10.4 | 74 % | 0 |

The share over 8.3 ms says little here: frames of a 120 Hz display land just above or below it, also without a drag.

Drags at 265 s, 20 s and 250 s: adopted or playing on without a refusal on both builds, and no underrun during any of them.

## What is left

- One frame of 25 ms (three refreshes of the display) when the clip enters another track: its element is made and drawn again in the new lane, about 16 ms of page work and the drawing after it.
- In a cloud project the notes are still checked whenever the project resolves, but no longer on each drag step.
