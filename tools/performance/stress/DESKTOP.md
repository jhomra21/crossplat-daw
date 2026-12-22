# Desktop target (packaged app): build, drive, measure

Phase 1: written, nothing run. Desktop results are only ever compared with desktop results (master against release-fixes, each built the same way). Web numbers are shown beside them in `compare-targets.ts`, never used as their baseline.

## Build the production package locally (no publishing, notarizing or installing)
For each commit (master, release-fixes), in its own worktree, after `bun install`:
1. `VITE_CONVEX_URL=https://fixture.convex.cloud NODE_ENV=production bun run build` is not needed for desktop: the renderer is built by Forge's Vite plugin and production mode pins its own URLs (apps/desktop/vite.renderer.config.ts:18-29).
2. `bun run build` in packages/control-cli (for diagnostics through `dist/daw-control.js`).
3. `cd apps/desktop && DAW_FORGE_NODE=<node <24.16 or 25.x> VST3_SDK_PATH=/Users/juan/Documents/vst3sdk-3.8.0 bun run package`
   - `package` runs scripts/run-local.ts: it rebuilds the native artifacts with CMake (scripts at release.config.ts:69-130; VST3 scanner/worker, then the audio host in Release), strips every signing variable, and sets `DAW_LOCAL_UNSIGNED_PACKAGE=1` (run-local.ts:34-49), so no signing identity, notarization or publish credentials are needed and nothing is uploaded.
   - Output: `apps/desktop/out/Crossplat DAW-darwin-arm64/Crossplat DAW.app`. Set `PERF_MAC_APP` to that executable for another worktree.
   - This Mac has Node v26.5.0 on PATH, which run-forge.ts:6-12 rejects (major >= 26 or 24.16+). A Node below 24.16 or 25.x must be installed and given as `DAW_FORGE_NODE`; none was checked yet.
   - Finding: the VST3 scanner and worker are built with `CMAKE_BUILD_TYPE=Debug` (release.config.ts:84). VST3 worker CPU and deadline numbers from a local package therefore come from a Debug worker; state this next to every VST3 result and check what the shipped release builds use before drawing conclusions.
   - Unsigned local packages may be refused by the trust/fingerprint/codesign gates for plug-ins; those gates stay on and a refusal is recorded as a finding.
4. Estimates (unverified, nothing built): package about 0.5-1 GB on disk (Electron framework plus native artifacts); build 10-25 min cold per commit (CMake plus Forge); two commits about 1-2 GB. Per-project runs add the profile directory: the app copies the imported archive into its profile (about the archive size, see budget.ts) and the harness deletes it afterwards. The 15 GiB free-disk floor applies to every desktop run.

## Drive it with an isolated profile
- Fuses: `EnableNodeCliInspectArguments: false` and `RunAsNode: false` (forge.config.ts:450-453) block Node inspector flags only. Chromium's `--remote-debugging-port` is not a Node flag, and the repo's packaged acceptance tools already use it (tools/acceptance/track-freeze-packaged.ts:346, ruler-seek-packaged.ts:58), as does the harness's launch.ts. So CDP works on the packaged app; this was read, not run.
- `launch()` (contract/launch.ts) passes `--user-data-dir=<temp profile>`, `DAW_DESKTOP_USER_DATA` and `DAW_CONTROL_AUTH_PATH`, so the installed app's data and settings are untouched. The single-instance lock (main.ts:322) is per user-data directory in Electron; this is expected to let it run beside an open installed app but is unverified. Close the installed app anyway.
- `desktop-session.ts` returns the harness `Session`, so the in-page interaction and frame scripts (interactions/page-scripts.ts, interactions.ts) run unchanged on both targets. It repeats the short open sequence of session.ts because that file takes only a browser path.

## Hooks needed in the other worker's files (not edited)
1. `interactions/session.ts` / `launch-run.ts`: let a run take an injected session opener (or executable, args, root URL and fixture) instead of the fixed Helium + dev-server + 30-track path. `launch-run.ts:180` calls `openSession` with `fixture: "30-track"`.
2. `contract/spec.ts` `fixtures`: a stress-archive entry (or accept an arbitrary fixture value).
3. `interactions/run.ts`: `--target web|desktop`, `--spec <id>`, and per-process split (use `process-split.ts`).
4. Audio-health counters: web needs `AudioEngine.getRuntimeSnapshot()` exposed to the page; desktop reads `host diagnostics-v2` via the control CLI (measure-mac.ts:40-70).

## Desktop-only measurements
- Native audio host as its own process (`daw-audio-host-macos`): CPU and memory from `process-split.ts`; block deadline misses, rejected blocks, processing p50/max from `host diagnostics-v2` read before and after each interaction (difference = misses during it); underruns from the same diagnostics (`rejectedBlocks`; whether a separate underrun counter exists is unverified).
- Time from Play to first sound: measure.mac's play-after-load flow (contract/mac-play-after-load.ts) is the existing method; reuse it with stress archives. Web equivalent is the first non-silent meter or the engine's first processed block.
- Split memory and CPU per process: main, renderer, GPU, audio host, VST3 workers (process-split.ts).
- A desktop run with any deadline miss, rejected block or worker crash fails regardless of frame results.

## Run order (desktop), smallest first
1. Package once (above); `bun tools/performance/contract/measure-mac.ts` style smoke on the 30-track fixture to confirm the package launches and CDP attaches.
2. Pilot: ladder-006 through the harness with the injected opener; then ladder-030, 060, 100, 200; then the single-variable set.
3. VST3 set: 10/30/60 instances (ValhallaSupermassive; AE-08 only if cataloged in the isolated profile) mixed with built-ins; editor open/close, parameter automation, save and reopen. Insertion is through the Effects browser UI (drive.addValhallaSupermassive), one instance per UI sequence, so 60 instances take a long time (estimate 30-90 s each, unmeasured): plan roughly 30-90 min for 60 and run it last. Whether 60 workers are allowed is unverified.
4. `bun tools/performance/stress/compare-targets.ts --web <dir> --desktop <dir> --out <dir>`.
