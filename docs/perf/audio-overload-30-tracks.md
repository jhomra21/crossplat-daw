# Why ladder-030 plays at half speed in the browser

Date: 2026-12-28. Code: `8af19ca64`. Machine: MacBook with M3 Pro (6 performance and 6 efficiency cores, 18 GB), Helium
159.0.8154.112. No app code is changed on this branch.

## Cause

The audio thread needs **5.04 ms for every 2.667 ms block** (128 frames at 48 kHz), so 0.53 s of audio plays per second.
About two thirds of that time goes to a second copy of the project's effects, built from Web Audio nodes and JavaScript
worklets. The portable core already renders all the sound; during normal playback the second copy adds nothing to it.

| Proof, one page, ladder-030, back to back | Second copy's processors on | Off | On again |
| --- | --- | --- | --- |
| Audio seconds per wall second | 0.528 | **1.128** | 0.531 |
| Audio thread CPU time per block | 5.05 ms | 2.35 ms | 5.02 ms |
| Core processor alone, per block | 1.68 ms | 1.63 ms | 1.69 ms |

Above 1.0 the page was catching up on its backlog. "Off" returns early from each JavaScript processor. The second
copy's native nodes (gains, filters, delays) still ran, so removing it completely should save more.

This is one browser run (exploratory), but it switches the cause off and on within that run. An earlier uninstrumented
run gave the same ratio (0.52).

## 1. Does the audio thread exceed its budget?

Yes, on average and all the time. The browser's worklet clock has a 1 ms step, so averages over 1,300 to 3,400 blocks
are sound, but **the worst single block in the browser is only known to about 1 ms** (core: 2 to 3 ms). Offline, the core's
worst block was 2.4 ms at the start of the project and 3.5 ms in the full section (99th percentile about 1.75 and 2.3 ms).

| Suspect | Verdict | Evidence (ladder-030) |
| --- | --- | --- |
| Waiting or blocking | Out | The thread was on a CPU 99.9% of the time, 0.3% of it in the kernel |
| Efficiency core | Out | 100.0% of its time on performance cores, at 3.7 GHz |
| Missing real-time priority | Out | "Realtime AudioWorklet thread", priority 97, real-time policy |
| Second Web Audio graph | **In** | See above: 112 worklets appeared just before Play, all of them its effects and meters |
| Messages and page copying | Out | 141 messages took 6 ms over 1,504 blocks: 0.004 ms per block |
| Metering | Out | Core meters 0.01 ms; the 35 meter worklets 0.001 ms |
| Garbage collection | Not a main cause | It would count as CPU time, and the table below leaves little room. Not traced separately |
| Slow wasm (baseline compiler) | Out | About 35 million instructions per block for the core in the browser (42 with the copy off, minus 7 with every processor off). Offline: 37 million optimized, 77 million baseline |
| Denormals | Not a main cause | About 5 instructions per cycle in the browser; offline, silent input costs less than sound (1.43 against 1.94 ms) |
| Effects running on silence | **In, second cause** | See fix 2 |
| Repeated work | **In, small** | Unchanged parameters are looked up again for every sample. See fix 3 |

### When the second copy is built

Before the page was used, 5 worklets existed. The rest appeared within 0.3 s, just before Play. The harness presses Home
before Play, and by code reading a paused seek builds the copy:

1. `useTimelinePlayback.ts:1343` calls `applyAutomationAtTimelineSec` (Stop does the same, line 1175).
2. That calls `resolveTrackAutomationBindings`, which creates the Web Audio nodes of every automated track.
3. If such a track has a Spectral effect, `settleTrackGraph` calls `refreshMixerRouting`, which builds **every** track.

The 6-track control fits: it has 3 automated tracks, none with Spectral, and only 3 track graphs appeared before Play. The
first clip drag then built all 7, because any track change calls `refreshMixerRouting`. So most users would get the full
copy at their first edit. Play without an earlier seek, stop or edit was not tested and may be unaffected.

## 2. Where the time goes

**Browser, first seconds of ladder-030, ms per block** (measured, one run, second copy on):

| Part | ms |
| --- | --- |
| Portable core (all audible sound) | 1.68 |
| Copy: modulation (chorus, flanger, phaser, ensemble, tremolo, autopan), 24 running | 0.84 |
| Copy: reverb, 7 | 0.54 |
| Copy: autofilter, 5 | 0.50 |
| Copy: limiter, 6 | 0.15 |
| Copy: saturator, 3 running | 0.13 |
| Copy: gate, 5 | 0.13 |
| Copy: spectral, 4 | 0.10 |
| Copy: delay 0.06, compressor 0.04, lofi 0.04, utility 0.02, meters 0.00 | 0.16 |
| Rest: native nodes (290 gains, 56 filters, 45 delays), calls into worklets, my probe | 0.82 |
| **Total (thread CPU time)** | **5.05** |

The rest is a subtraction. The probe's share of it was not measured.

**Inside the core, offline, full section (240 s), ms per block** (measured, 2 rounds under the quiet lock):

| Part | ms |
| --- | --- |
| Effects, all 88 | 1.32 |
| Instrument voices, 15 instruments | 0.31 |
| Mixing, routing, 35 nodes (includes meters, 0.01) | 0.23 |
| Audio clips, about 14 at once | 0.05 |
| Automation events | 0.03 |
| **Total** | **1.94** |

Installing schedules comes on top: 8.3 ms per 4 s, or 0.006 ms per block.

Saving when one effect type is removed (total, then per device):

| Effect | Count | ms | Each | | Effect | Count | ms | Each |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| EQ | 7 | 0.17 | 0.024 | | Chorus | 6 | 0.04 | 0.007 |
| Autofilter | 5 | 0.16 | 0.031 | | Flanger | 4 | 0.04 | 0.009 |
| Reverb | 7 | 0.15 | 0.022 | | Delay | 5 | 0.04 | 0.007 |
| Spectral | 4 | 0.10 | 0.025 | | Gate | 5 | 0.03 | 0.006 |
| Limiter | 6 | 0.10 | 0.016 | | Tremolo | 4 | 0.03 | 0.007 |
| Saturator | 4 | 0.09 | 0.022 | | Compressor | 6 | 0.02 | 0.003 |
| Ensemble | 5 | 0.08 | 0.017 | | Utility | 7 | 0.01 | 0.002 |
| Phaser | 4 | 0.05 | 0.013 | | Autopan, lofi | 9 | below noise | |

These add up to about 1.1 ms (leaving out autopan and lofi), not 1.32, because removing one type also changes delay
compensation and what later effects receive. Differences under about 0.03 ms are noise.

By instrument kind, removing the notes saves: synth 0.16, sampler 0.15, drum rack 0.05, granular 0.02 ms.

### Offline against browser

At the start of the project the core takes 1.54 ms offline and 1.63 to 1.69 ms in the browser (6 to 10% more), so the
offline split applies. The build used in the browser (refresh-stop fix) and master cost the same offline, 1.54 ms.

## 3. Scaling and the largest project

Core only, offline, full section, keeping the first n of 31 track channels with their effects:

| Tracks | 5 | 10 | 15 | 20 | 25 | 31 |
| --- | --- | --- | --- | --- | --- | --- |
| ms per block | 0.42 | 0.71 | 0.98 | 1.24 | 1.57 | 1.95 |

- **Tracks:** linear, about 0.06 ms per track with this effect density.
- **Effects:** about 0.015 ms each on average, from 0.002 (utility) to 0.03 (autofilter).
- **Clips:** about 0.004 ms per clip playing at the same time. The number of clips in the project hardly matters.
- **Voices:** about 0.02 ms per busy instrument. Cost per single voice was not measured.

Largest project like this one on this Mac (**estimates** from those lines, not tested):

| | Uses the whole budget | With 20% spare |
| --- | --- | --- |
| Today, second copy built | about 15 tracks | about 12 |
| Without the second copy | about 40 tracks | about 30 |

## 4. Would a normal user see it?

Yes, from roughly 15 tracks with this many effects. ladder-030 is dense but not absurd: 30 tracks, a group, 3 returns,
88 effects that process sound (2 to 3 per track) and 15 instruments. A 30-track project with few effects should play, because the
second copy costs mostly by effect. A slower laptop would reach the limit earlier; none was measured.

Most expensive in ladder-030: the second copy (about 3.3 ms), then the core's effects (1.3 ms), then instruments (0.3 ms).

The 6-track control always played at full speed. Its audio thread went from 0.70 to 1.32 ms per block after one clip drag.

## 5. Fixes, in order

| # | Fix | Saving per block | Output change | Risk |
| --- | --- | --- | --- | --- |
| 1 | Do not build the second copy during normal playback | **2.7 ms measured** with its JavaScript off; about 3.3 ms estimated with its native nodes gone too | None expected: the core makes the sound. Not compared in a recording | Medium |
| 2 | Skip effects while their input and tail are silent | 0.72 ms at the start (1.56 to 0.84), 0.02 ms in the full section; offline upper bound | 0.00002 at most over 5 s, after removing an 81-frame shift caused by my test; 0 in the full section | Medium to high |
| 3 | Look parameters up once per block unless they change | 0.09 to 0.11 ms at 30 tracks (5 to 7%), 0.03 ms at 6; offline, 3 rounds | **0**: bit-identical in 3 renders of 5 s | Low |

**1. Second copy.** Files: `packages/audio-engine/src/live-mixer-runtime.ts`, `audio-engine.ts`, `metering-runtime.ts`,
`master-fx-runtime.ts`. `origin/perf-leak-and-effects` already does this, but it is unmerged and its report says "not
ready to merge": input monitoring and the metronome still use the copy, and the first moments of monitoring may pass
without effects. Verify with ladder-030 for 60 s: ratio 1.0, no new underruns, one worklet after a seek, an edit and a
stop; then monitoring and metronome by recording.

**2. Silent effects.** At the start, 23 of 31 tracks (52 effects) had nothing to play in the 5 s I rendered. I removed
their effects, which is a bound and not an implementation. A real one must respect tails, oscillator phase, automation and
latency. Files: `native/audio-core/src/audio_core_graph_render.cpp` and the effect kernels. It does not help the busiest
section, so it lowers the average load but not the size limit.

**3. Parameter lookup.** `resolve_processor_parameter_frame` in `native/audio-core/src/audio_core_parameters.cpp`; about
six lines, saved as `params-fix.patch` with the evidence. Verify with the native tests and `bun run ci wasm test`. I
compared renders only and did not run those suites on the patch.

**After fix 1 alone** I estimate about 1.7 ms per block at the start and 2.1 to 2.2 ms (about 80%) in the full section, with
the slowest 1% of blocks near 2.5 ms. That plays, with little to spare, so fix 3 and cheaper EQ, autofilter and reverb
are worth doing next.

## Not verified

- One browser run per project. No repeat, no second Mac, no Windows PC, no desktop app.
- The browser run covered the project's first 40 s. The full section at 240 s was only measured offline.
- Fix 1 was tested by silencing processors, not with a build that never creates them. Fixes 2 and 3 were not run in a browser.
- The build path in section 1 comes from code reading, node counts and timing, not from a stack trace.
- After the clip drag in ladder-030 the app logged "instrument adoption failed" 8 times, then a defect, and playback
  stopped. It happened under overload, and with parts switched off by my probe near the end. I left the phases after the
  drag out of the results and did not look for the cause. It should be checked again once fix 1 is in.
- The underrun counter rose by about 188 per second even while the page was catching up, so I used the clock ratio
  instead. Why an earlier run's underrun duration (124 s) exceeds its lost time (62 s) is unresolved.

## Evidence

`/Users/juan/perf-interactions-results/step1/half-speed/`: browser data and analysis (`b030*`, `b006*`), offline logs
(`s1w-sweep1` to `3`), the patch, probe, thread counter, replay and scripts. Lid open, AC power and no sleep during the
browser runs; other processes used about a third of one core.

The offline replay compiles the stored project with the app's own playback path and runs it through the shipped worklet
host and wasm in Node 26. My unmodified wasm build is byte-identical to the shipped file.
