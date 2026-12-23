# Stress projects and run plan (phase 1: written, nothing run)

Everything here was written without running it: no typecheck, no build, no browser. Expect first-run fixes.

## Files
- `spec.ts` sizes (6/30/60/100/200 tracks) and the single-variable set (tracks=30; clips/track 1,8,32; notes/clip 8,64,256; devices/track 0,2,8; automation points/lane 0,100,1000; distinct assets 2,16,96; clip length 1,4,16 bars).
- `plan.ts` pure, seeded content plan. `audio.ts` runtime WAV synthesis (never committed). `budget.ts` disk/memory estimate and the 15 GiB free-disk refusal.
- `generator-runtime.ts` + `generate.ts` build the project in a browser page through `createLocalProject`, `createLocalAsset`, the timeline repository, `setLocalEffect*`, `setLocalAutomationEnvelope`, then export, re-import, verify counts, upload.
- `size-report.ts` prints per-project contents and estimates.

## Phase 2 commands, in order (smallest first)
1. `bun install`; `bun tools/performance/stress/size-report.ts` (contents, est. disk/memory; check coverage asserts).
2. `bun tools/performance/stress/generate.ts ladder-006` (pilot). Fix generator errors. Check `result.gaps`.
3. Build once: `VITE_CONVEX_URL=https://fixture.convex.cloud NODE_ENV=production bun run build`.
4. Pilot interactions on ladder-006 with the existing harness (`bun run perf:interactions -- --pilot --dist <dist>/client --out /abs/pilot`) after the hook below.
5. Gain check: read master peak, rerun generate with `--trim-db` until the meter stays below 0 dB.
6. Then ladder-030, 060, 100, 200, then the single-variable set; stop a size on the first refusal and record it.

## Web plan (per project)
Open time; Play to first sound; plain playback; scrub; zoom; scroll; clip drag; 20-clip selection drag; trim; fader/knob moves while playing; open device panels; undo/redo; 10-minute playback soak. Record p50/p95/p99/worst, share over 8.3 ms, long tasks, memory, per-process CPU, and audio health (DSP load, missed blocks/underruns, late schedules from engine counters). A project with any dropout is marked failed whatever its frame numbers say.

## Desktop VST3 plan
Packaged app only (`VST3_SDK_PATH=/Users/juan/Documents/vst3sdk-3.8.0 bun run package` in apps/desktop; build control-cli), isolated profile via `DAW_DESKTOP_USER_DATA` and `DAW_CONTROL_AUTH_PATH`. Plug-ins: ValhallaSupermassive (installed) and the AE-08 test plug-in only if cataloged in the isolated profile. 10/30/60 instances mixed with built-ins, inserted through the Effects browser; editor open/close; parameter automation; state save/reopen. Record `host diagnostics-v2` (deadline misses, rejected blocks, processing p50/max, worker crashes) and UI frames. Keep the trust, scanner, fingerprint and worker-isolation gates on.

## Growth table
Rows: interaction x metric. Columns: 6/30/60/100/200 tracks. Label each row by fitting the single-variable runs: flat (no change with tracks), grows with visible content (changes with clips on screen, not tracks), grows with whole project (changes with off-screen content). Also report the first size over 8.3 ms and the first size with audio dropouts.

## Capacity versus performance
`LIMITS.md` lists every engine limit with file:line, what the user sees and what cost depends on it. Nodes = tracks + groups + returns + 1, capped at 64, so `boundary-fit-057` (64 nodes) is the largest size in this mix that should play and `boundary-over-058` the first that should not; 100 and 200 tracks stay full size. `size-report.ts` prints each project's predicted verdict (`expectedPlayback`). A project that is refused still gets every UI measurement (open, scroll, zoom, drag, scrub while stopped) and its audio result is REFUSED. REFUSED is not a pass and is not a frame result; the playing interactions are skipped (`playback: false` hook) and the Play message is recorded.

## Known limits that block sizes (record as findings, do not lower the load)
- Graph caps: 64 nodes, 256 edges, 512 processors (native/audio-core/src/audio_core_internal.h:78-80; portable-wasm-protocol.ts:30-31; check at portable-session-compiler.ts:680-682). 100 and 200 tracks very likely refuse to play.
- Assets 256 total including 128 Drum Rack slots (audio_core.h:185; portable-wasm-protocol.ts:33), so at most ~128 clip assets.
- 64 live static worklets (processor-release-contract.ts:2, live-worklet-budget.ts:25).
- Single tempo and time signature only: no tempo map.
- Control commit limits: 100 actions, 256 KiB, 500 MIDI events/clip, 1000 points/lane (packages/control/src/actions.ts:449,603,611).

## Unverified
Generator: master chain not written (target id unknown), effects without a verified default factory are skipped and listed in `gaps`, sample instruments get default params (silent), MIDI note shape, automation parameter ids and units. Harness: needs a hook to accept stress archives (`contract/spec.ts` fixtures map), a hook exposing `AudioEngine.getRuntimeSnapshot()` (audio-engine.ts ~170-210) for dropout counters, and verified selectors for trim, 20-clip selection and device panels. Nothing was typechecked or run.
