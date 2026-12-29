# Why ladder-030 plays at half speed in the browser

Date: 2026-12-28. Code: `8af19ca64`. Machine: M3 Pro (6 performance and 6 efficiency cores), Helium 159.0.8154.112.
No app code is changed on this branch. A block is 128 frames at 48 kHz, so the audio thread has 2.667 ms for each.

The audio thread needs **5.04 ms per block**, so about 0.53 s of audio plays per second. About two thirds of that goes
to a second copy of the project's effects, built from Web Audio nodes and JavaScript worklets. The portable core already
makes all the sound. Switching the copy's JavaScript processors off and on during one playback proves it:

| One page, ladder-030 | Copy on | Off | On again |
| --- | --- | --- | --- |
| Audio seconds per wall second | 0.528 | **1.128** (catching up) | 0.531 |
| Audio thread CPU time per block | 5.05 ms | 2.35 ms | 5.02 ms |

This is one instrumented run. The orchestrating thread also ran a build without the copy (`perf-leak-and-effects`,
`ce4c71f9b`): ratio 1.00 in two passes, but only over 0.5 s and 1.1 s, because that build stops at 2.08 s with the
refresh error that `fix-playback-refresh-stop` addresses. A 65 s run of both branches merged is queued separately.

## 1. Who builds the second copy

**Measured:** 5 worklets existed before the page was used. Another 112 appeared within 0.3 s, just before Play, without
any edit. The harness presses Home before it presses Play.

**From code reading** (it fits the counts and timing; no stack trace was taken), the Home seek builds it, not Play:

1. A seek while paused calls `applyAutomationAtTimelineSec` (`useTimelinePlayback.ts:1343`). Stop does too (line 1175).
2. `resolveTrackAutomationBindings` (`live-mixer-runtime.ts`) then creates the Web Audio nodes of every automated track,
   and creating them installs the track's effects.
3. If one of those tracks has a Spectral effect, `settleTrackGraph` calls `refreshMixerRouting`, which builds **every**
   track. ladder-030 has such a track.

The 6-track control fits. It has 3 automated tracks, none with Spectral, and got 3 track graphs before Play. Its first
clip drag built all 7, because every track change calls `refreshMixerRouting`. Audio thread time per block went from
0.70 to 1.32 ms. Play with no earlier seek, stop or edit was not tested.

## 2. Cost split

**Browser, first seconds of ladder-030, copy on** (measured, one run):

| Part | ms per block |
| --- | --- |
| Portable core | 1.68 |
| Copy: modulation effects (chorus, flanger, phaser, ensemble, tremolo, autopan) | 0.84 |
| Copy: reverb | 0.54 |
| Copy: autofilter | 0.50 |
| Copy: limiter 0.15, saturator 0.13, gate 0.13, spectral 0.10 | 0.51 |
| Copy: delay, compressor, lofi, utility, meters | 0.16 |
| Rest, by subtraction: native nodes, calls into worklets, my probe | 0.82 |
| **Total (thread CPU time)** | **5.05** |

**Inside the core, offline, at 240 s where everything plays** (mean of 2 rounds under the quiet lock):

| Part | ms per block |
| --- | --- |
| 88 effects | 1.32 |
| 15 instruments | 0.31 |
| Mixing and routing, including meters (0.01) | 0.23 |
| Audio clips, about 14 at once | 0.05 |
| Automation events | 0.03 |
| **Total** | **1.94** |

The most expensive effect types, by removing one at a time: EQ 0.17 (7 devices), autofilter 0.16 (5), reverb 0.15 (7),
spectral 0.10 (4), limiter 0.10 (6), saturator 0.09 (4), ensemble 0.08 (5). The others save 0.05 ms or less each.
Differences under about 0.03 ms are noise.

The offline split applies to the browser: at the start of the project the core takes 1.54 ms offline and 1.63 to 1.69 ms
in the browser.

## 3. What the core could save

Offline means of 3 alternating rounds, 5 s each, under the quiet lock. Neither was run in a browser.

| Change | At 0 s | At 240 s | 6 tracks | Output identical? |
| --- | --- | --- | --- | --- |
| Look parameters up once per block unless they change | 1.56 to 1.45 ms | 2.00 to 1.90 ms | 0.45 to 0.42 ms | **Yes, bit for bit**, in all three projects |
| Drop the effects of tracks with nothing to play | 1.56 to 0.84 ms | 2.00 to 1.97 ms (within noise) | not run | **No** at 0 s, see below. Yes at 240 s |

**Parameter lookup.** `resolve_processor_parameter_frame` in `native/audio-core/src/audio_core_parameters.cpp` resolves
every parameter again for every sample. The patch, about six lines, does it only at a block start, at an event, or when
values arrive per frame. It is saved as `params-fix.patch` with the evidence. I compared renders only: the native tests
and `bun run ci wasm test` still have to run on it. Low risk.

**Idle tracks.** At 0 s, 23 of 31 tracks (52 effects) had nothing to play in those 5 s. I removed their effects from the
project, so this is an **upper bound, not an implementation**. The output moved by 81 frames, because removing devices
also shortens the delay compensation. After aligning the two renders the largest sample difference was 0.00002. A real
version must keep latency, tails, oscillator phase and automation. It lowers the load in sparse sections only: at 240 s
one track was idle. Medium to high risk.

## Not verified

- One browser run per project, on one Mac, covering the first 40 s. The section at 240 s was only measured offline.
- After a clip drag in ladder-030 the app logged "instrument adoption failed" until it gave up, and playback stopped.
  That was under overload with my probe active. I did not look for the cause, and left those phases out.

## Evidence

`/Users/juan/perf-interactions-results/step1/half-speed/`: `b030*` and `b006*` (browser), `s1w-sweep1` to `3` (offline),
`params-fix.patch`, scripts, and `leak-build/` (the orchestrating thread's run). The longer first version of this report,
with the ruled-out suspects and estimates of the largest project, is in commit `ed666b2aa`.
