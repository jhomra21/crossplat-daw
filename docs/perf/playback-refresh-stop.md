# Playback stopped by itself at 30 tracks

**Measurements are incomplete:** see "Performance" for the runs that are missing.

Measured on the Mac (Helium, 48 kHz, 120 Hz display) on 2026-12-28 with the stress project `ladder-030`. Not measured on Windows or in the desktop app.

## What was wrong

Playback of `ladder-030` stopped at 2.28 s when played from the start, and at 15.78 s in the interaction run. There were two faults. The first hid the second.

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

## The fix

- `releaseExpiredPreparations` (`src/lib/portable-playback-session.ts`) releases no preparation while a refresh is in flight. The first report after the refresh releases them. Retired assets and Stretch leases are still released during a refresh. The refresh already counted those pages as taken, so its page budget does not change. An adoption needs no such rule: its table names only preparations it made itself.
- When a late refresh is rolled back, a source it had started fades out for 6 ms and its preparation cannot be released yet. It is now kept on the list and released by a later report. Before, it was lost and its pages stayed taken.
- `daw_audio_core_write_paged_asset_page` marks a page that is written again as recently used. This changes the committed wasm.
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

## Proof

- `ladder-030` from the start: the base stops at 2.18 to 2.28 s in 3 of 3 passes. The fixed build reached 65 s in 3 of 3. That build was made before the last two changes (recording no longer waits, unknown reasons are accepted) and before the merge of master; the pass on the final build is still missing.
- A refresh that ends after its window: a scratch build forced this 10 times in one 65 s run. Each time the refresh ran again from the playhead and playback went on.
- The tests in `src/lib/portable-paged-refill.test.ts` use a fake session that refuses a table naming a released preparation, as the worklet does. They cover a clip end, a window end, a pause, a seek, a loop wrap, an edit, a stop and a recording during a refresh, and 250 s of refreshes that are all slow.
- The playback model test on master (`tools/tear/playback.tear.ts`) had found both faults independently and skipped them as known bugs (`released-preparation-sent`, `loaded-page-evicted`). Without those two skips master fails and this branch passes 600 of 600 runs. The skips are removed. Its fake audio thread now marks a page that is written again as recently used, as the engine does.

## Performance

`ladder-006`, base `8af19ca64` (origin/master) against `d4ffdea9a`, production builds, alternating runs. Three runs per side were planned. Done so far: 2 of 3 frame runs per side, and memory 1 of 3 on the base and 2 of 3 on the fix. The lid was closed after that, so the rest could not be run. All runs below are valid (lid open, AC power, no sleep, no failed interaction). With so few runs these are single values, not medians, and they do not settle whether anything got worse.

| | base, runs 1 / 2 | fix, runs 1 / 2 |
|---|---|---|
| cold Play to first sound | 55.0 / 61.9 ms | 62.1 / 65.1 ms |
| cold Play to first playhead move | 38.4 / 45.4 ms | 45.5 / 40.2 ms |
| Play to first sound | 100.2 / 62.1 ms | 69.8 / 73.0 ms |
| playing, frame p50 | 8.3 / 8.3 ms | 8.3 / 8.3 ms |
| playing, frame p95 | 10.0 / 9.9 ms | 10.3 / 10.1 ms |
| playing, worst frame | 32.6 / 41.7 ms | 41.5 / 33.3 ms |
| scrub while playing, worst frame | 10.4 / 10.4 ms | 17.0 / 10.4 ms |
| horizontal scroll while playing, worst frame | 24.1 / 18.7 ms | 25.5 / 25.3 ms |
| memory while playing | 1,073 MB / missing | 1,054 / 1,053 MB |
| memory after use | 836 MB / missing | 731 / 839 MB |

`ladder-030` on the first fixed build: first sound after 130 to 144 ms in three passes. On the base, 138 ms in the first pass and 1.27 to 1.34 s in the next two, which followed a stop. With the instrumented fixed build, playing pinned at most 124 to 128 of the 128 page slots and 34 to 35 of the 64 preparations. There is no base figure for that, because the base stops after 2 s.
