# Playback stopped by itself at 30 tracks

Measured on the Mac (Helium, 48 kHz, 120 Hz display) on 2026-12-28 with the stress project `ladder-030`. Not measured on Windows or in the desktop app.

## What was wrong

Playback of `ladder-030` stopped at 2.28 s when played from the start, and at 15.78 s in the interaction run. There were three faults. The first hid the second, and the third only shows after a Pause.

**1. A clip that ended during a schedule refresh.** While a project plays, the page extends the schedule every few seconds (a refresh). A refresh sends the audio thread a full table of sources, including the clips that already play. At 30 tracks it takes 0.5 to 1.5 s. Meanwhile, every position report released the prepared pages of clips that had ended. If a clip ended during the refresh, the table still named its preparation, the audio thread refused the table, refused the rollback for the same reason, and the session was torn down.

The instrumented run, playing from the start:

    refresh-start    currentFrame 90112, window 0 to 180000
    release          frame 97408, preparation 13, stopFrame 96000, refreshing: true
    host-rejected    16 sources, first failure: preparation missing, id 13, stopFrame 96000
    refresh-catch    positionFrame 109568, baselineEndFrame 180000
    host-rejected    8 sources (the rollback), preparation missing, id 13
    rollback-failed  sources-replaced was rejected

109,568 frames is 2.2827 s. The 15.78 s stop is the same: six clips ended at frame 742,407 during a refresh, and the table was refused at frame 757,376 (15.7787 s).

The playhead had not reached the end of the window in either case. The analysis before the experiment expected that. Any clip that ends during a refresh is enough.

**2. A page that was needed was thrown out.** With the first fault fixed, playback stopped at 46 s with `missing-page`. A refresh writes a run of audio pages, and a run can contain pages that are already in memory. The engine accepted such a write without marking the page as recently used, so a later write of the same refresh could evict it. In the project the missing page had been written by the same refresh, 60 steps earlier, while the refresh needed 108 of the 128 page slots.

**3. A Pause that came during a refresh left pages pinned.** With the first two faults fixed, `ladder-030` still stopped by itself once in 6 passes to 60 s: the second pass of one run, after Play, Pause, Home and Play, stopped at 14.5 s with `missing-page`. A refresh asks the audio thread for each source's range, and the audio thread pins the pages of a range it grants. The page checked for a Pause between getting the grant and writing it down. A Pause in that moment dropped the grant, so nothing released it. Seeking did not free it either; it lasted until the session ended. Later refreshes did not count those pages. The refresh that starts at 14.1 s is the tightest of the project (124 of 128 slots pinned once it is done), so a few uncounted pages are enough to make it evict a page it still needs.

That run had no instrumentation, so nobody saw its Pause land in that moment. The experiments under "Proof" press Pause there on purpose, and playback then stops at the same place. Master has the same code. The fault does not depend on how fast the audio runs.

## The fix

- `releaseExpiredPreparations` (`src/lib/portable-playback-session.ts`) releases no preparation while a refresh is in flight. The first report after the refresh releases them. Retired assets and Stretch leases are still released during a refresh. The refresh already counted those pages as taken, so its page budget does not change. An adoption needs no such rule: its table names only preparations it made itself.
- When a late refresh is rolled back, a source it had started fades out for 6 ms and its preparation cannot be released yet. It is now kept on the list and released by a later report. Before, it was lost and its pages stayed taken.
- `daw_audio_core_write_paged_asset_page` marks a page that is written again as recently used. This changes the committed wasm.
- `preparePagedSources` (`src/lib/portable-paged-sources.ts`) writes a granted range down before it checks for a Pause, so the refresh releases it with the others. This is page code only: the wasm and the worklet file do not change.
- The recording check leaves out preparations of clips that have ended, because a refresh in flight may still hold them. Recording does not wait for a refresh.
- The audio thread says why it refused a source table (`missing-preparation`, `stale-epoch` and so on; codes only, no project data). A missing or unknown reason, from a worklet file of another version, is read as `unspecified`.
- When a rollback fails, both errors are logged.

## What it does not fix

**On this branch alone, the audio does not play at real speed at 30 tracks.** "Plays past 60 s without stopping" does not mean that it sounds right. The audio clock itself runs at 0.52 to 0.53 of real time, on the base and with the fix alike, so the audio thread does not finish its work in time. The browser counts thousands of underruns.

The cause is a separate, older fault: a second set of Web Audio effects is built next to the portable core. The branch `perf-leak-and-effects` removes it. With both branches merged, `ladder-030` played two passes of 65 s and one of 280 s at 1.00 of real time, with no new underruns. Those passes were measured in that other work, not in the runs below, which are this fix without that branch:

| 30 tracks, from the start | wall time | audio clock / wall | engine position / wall | underruns |
|---|---|---|---|---|
| base, 3 passes (until it stops) | 3.0 to 4.1 s | 0.52 to 0.53 | 0.52 | 565 to 752 |
| fix, 3 passes to 65 s | 122.5 to 123.9 s | 0.52 to 0.53 | 0.52 to 0.53 | 22,929 to 23,311 |

The engine position does not lag behind the audio clock: both are slow by the same amount. The project has 0 to 8 effects per track (median 2; 82 on the 30 tracks), 15 instruments, and 7 more effects on the group and the returns. This browser has no `renderCapacity`, so the load itself was not read.

**A refresh that fails for another reason still stops playback.** The user then sees: "Playback stopped: the audio engine ran into a problem. Press Play to try again." Keeping playback running, and an overload indicator, are product decisions that were left out.

**The certification hash is still open.** `tools/certification/expectations.json` holds the hash of the worklet host file from before this change, so a certification run will report a mismatch. The file is to be updated in one certification run after all the playback branches are merged.

## Where `missing-page` can come from

A refresh first loads its pages, unpinned, and then asks for each source's range, which pins them. The engine only evicts the least recently used unpinned page, and a refresh does not start when the pages it needs and the pinned pages it knows of are more than 128. So a page it needs can only be lost when the engine does not count it as recently used, or when something is pinned that the refresh does not know of.

| Way | Possible now |
|---|---|
| a resident page written again counts as old | no, fault 2 |
| a grant dropped by a Pause | no, fault 3 |
| two loads at the same time | no: a refresh, an edit and a seek wait for each other |
| a position report or a seek releases a page the refresh needs | no: nothing is released during a refresh, and a seek waits for it |
| a range reads a page the refresh did not load | no: both use the same first and last page |
| a failed edit keeps its ranges for the next attempt, and a refresh in between does not count them | yes, from reading the code. A test that failed an edit, with and without undoing it, did not stop playback. The branch `fix-edit-while-playing` releases these ranges before a refresh |

Only a Pause caused the leak. Edits and seeks do not cancel a refresh. They could meet the leaked pages afterwards: an edit would then fail and be tried again, and so would a seek.

## Proof

- `ladder-030` from the start: the base stops at 2.18 to 2.28 s in 3 of 3 passes. The fixed build reached 65 s in 3 of 3. The build after that (`d4ffdea9a`), with a Pause and Home between two passes, reached 60 s in 5 of 6 passes and stopped once at 14.5 s (fault 3).
- Fault 3 in the browser, one run per build, Pause pressed right after a refresh asked for a source's range at 40 s, then Home and Play: the build before the fix stopped at 14.49 s with `missing-page`; the fixed build (`afa489331`) played to 62 s with no console errors.
- After the fix for fault 3 (`afa489331`), three more runs of Play, Pause, Home and Play: 6 of 6 passes reached 60 s, with an empty console.
- Fault 3 outside the browser: the real controller, worklet file and wasm with the clips, effects and automation of `ladder-030` (without instruments, with constant test audio, and with Stretch clips as Re-Pitch). Pause was pressed at 15 moments of a refresh near 60 s, then Home and Play to 62 s. Before the fix, 5 of the 5 moments in which a source's range was being granted stopped the second pass. The 10 moments while pages were still loading did not. After the fix, none of the 15 did. The stops were at 6.1 and 40.3 s, not 14.5 s, because the replay cuts its windows differently.
- A refresh that ends after its window: a scratch build forced this 10 times in one 65 s run. Each time the refresh ran again from the playhead and playback went on.
- The tests in `src/lib/portable-paged-refill.test.ts` use a fake session that refuses a table naming a released preparation, as the worklet does. They cover a clip end, a window end, a pause (also while a source's range is being granted), a seek, a loop wrap, an edit, a stop and a recording during a refresh, and 250 s of refreshes that are all slow.
- The playback model test on master (`tools/tear/playback.tear.ts`) had found both faults independently and skipped them as known bugs (`released-preparation-sent`, `loaded-page-evicted`). Without those two skips master fails and this branch passes 600 of 600 runs. The skips are removed. Its fake audio thread now marks a page that is written again as recently used, as the engine does.

## Performance

`ladder-006`, base `8af19ca64` (origin/master) against `d4ffdea9a`, production builds, 3 runs per side, alternating. All runs are valid (lid open, AC power, no sleep, no failed interaction). Nothing got worse by more than the runs differ among themselves.

The fix for fault 3 came after these runs. It moves one check behind the lines that record a grant and adds no request, so the runs were not repeated.

| | base: median (runs) | fix: median (runs) |
|---|---|---|
| cold Play to first sound | 61.9 ms (55.0 / 61.9 / 70.1) | 62.1 ms (62.1 / 65.1 / 61.9) |
| cold Play to first playhead move | 45.4 ms (38.4 / 45.4 / 53.3) | 45.4 ms (45.5 / 40.2 / 45.4) |
| Play to first sound | 67.3 ms (100.1 / 62.1 / 67.3) | 72.0 ms (69.8 / 73.0 / 72.0) |
| playing, frame p50 | 8.3 ms (8.3 / 8.3 / 8.3) | 8.3 ms (8.3 / 8.3 / 8.3) |
| playing, frame p95 | 9.9 ms (10.0 / 9.9 / 9.0) | 10.1 ms (10.3 / 10.1 / 8.9) |
| playing, worst frame | 41.6 ms (32.6 / 41.7 / 41.6) | 41.5 ms (41.5 / 33.3 / 42.0) |
| scrub while playing, frame p95 | 10.2 ms (10.0 / 10.3 / 10.2) | 10.1 ms (10.3 / 10.1 / 9.9) |
| scrub while playing, worst frame | 10.4 ms (10.4 / 10.4 / 16.6) | 10.4 ms (17.0 / 10.4 / 10.3) |
| horizontal scroll while playing, frame p95 | 17.1 ms (17.2 / 17.1 / 16.8) | 17.1 ms (17.1 / 17.2 / 16.9) |
| horizontal scroll while playing, worst frame | 24.1 ms (24.1 / 18.7 / 25.0) | 25.3 ms (25.5 / 25.3 / 25.0) |
| memory idle | 864 MB (866 / 863 / 864) | 856 MB (792 / 864 / 856) |
| memory while playing | 1,073 MB (1,073 / 1,073 / 1,041) | 1,054 MB (1,054 / 1,053 / 1,063) |
| memory after use | 831 MB (836 / 831 / 829) | 827 MB (731 / 839 / 827) |
| CPU idle | 58 % (54 / 58 / 61) | 54 % (54 / 53 / 60) |
| CPU while playing | 80 % (80 / 80 / 79) | 80 % (78 / 80 / 80) |

`ladder-030` on the first fixed build: first sound after 130 to 144 ms in three passes. On the base, 138 ms in the first pass and 1.27 to 1.34 s in the next two, which followed a stop. With the instrumented fixed build, playing pinned at most 124 to 128 of the 128 page slots and 34 to 35 of the 64 preparations. There is no base figure for that, because the base stops after 2 s.
