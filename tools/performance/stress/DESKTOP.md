# Desktop target (packaged app): build, drive, measure

Written, nothing run. Desktop results are only compared with desktop results (master against release-fixes, each built the same way). Web numbers sit beside them in `compare-targets.ts` and are never a baseline for desktop.

## Build the production package locally (no publishing, notarizing or installing)
For each commit (master, release-fixes), in its own worktree, after `bun install`:
1. `bun run build` in packages/control-cli (gives `dist/daw-control.js`, used for native diagnostics).
2. `cd apps/desktop && VST3_SDK_PATH=/Users/juan/Documents/vst3sdk-3.8.0 bun run package`
   - `package` runs scripts/run-local.ts: it rebuilds the native artifacts with CMake (release.config.ts:69-130), deletes every Apple signing and notarization variable from the environment and sets `DAW_LOCAL_UNSIGNED_PACKAGE=1` (run-local.ts:34-49). It needs no identity, certificate, notary profile or publish token, and uploads nothing. Forge builds the renderer itself in production mode (vite.renderer.config.ts:18-29), so no separate web build is needed.
   - Output: `apps/desktop/out/Crossplat DAW-darwin-arm64/Crossplat DAW.app`; run it by `.../Contents/MacOS/Crossplat-DAW` and point `PERF_MAC_APP` at it for the other worktree. The installed app is never touched: nothing is copied to /Applications.
   - Signing for a comparable result: none. The signed build (`release:mac:package`, run-release.ts) needs `APPLE_SIGNING_IDENTITY` plus notary credentials and is not used here. Unsigned packages are what every packaged acceptance tool in tools/acceptance runs.
   - Estimates (nothing built): about 0.5-1 GB on disk per package; 10-25 min per cold build; two commits about 1-2 GB. The 15 GiB free-disk floor applies.
3. **Node for Forge.** run-forge.ts:6-12 rejects Node >= 26 and 24.16-24.x. On this Mac PATH finds Homebrew's v26.5.0 first (rejected), but `/usr/local/bin/node` is **v25.8.1**, which the check accepts (major 25), and run-forge.ts lists `/usr/local/bin/node` among its candidates. So `bun run package` should pick it up without any change. If not, set `DAW_FORGE_NODE=/usr/local/bin/node`. The Homebrew node@22 is broken (missing libsimdutf.33.dylib) and is not needed. Other Node binaries found: v24.19.0 (Codex runtime, rejected: 24.16+), v24.21.0 (ChatGPT app, rejected), v22.23.5 (Raycast runtime, would also work), v26.15.1 (vite-plus, rejected). Nothing was installed or repaired. Not verified: that Forge completes under 25.8.1.

## Debug VST3 scanner and worker (correction)
The scanner and worker are built with `CMAKE_BUILD_TYPE=Debug` and `BUILD_TESTING=ON` (release.config.ts:84-92) inside `rebuildNativePackageArtifacts`. `run-release.ts:75` calls the same function, so **the released app ships the Debug worker too**, not only local packages. The audio host is the only native artifact built in Release (release.config.ts:96-101). The artifact paths are fixed (release.config.ts:185-191).
Does anything depend on Debug? Read, not run:
- The worker/scanner sources contain only `static_assert`s (compile time, build-type independent): worker-control-service.h:27, vst3-worker.cpp:72, worker-supervisor.h:348,354, worker-transport.cpp:67. No `assert(`, `NDEBUG` or build-type conditional was found in native/plugin-host.
- CMake sets only `-Wall -Wextra -Werror` (plugin-host/CMakeLists.txt:43,61,84,92), no sanitizers or build-type flags. `BUILD_TESTING=ON` only adds the `daw-plugin-host-worker-test` target (CMakeLists.txt:143) and the audio-core tests are not built in this directory.
- The SDK hosting sources are compiled directly (CMakeLists.txt:48-50), without the SDK's own CMake, so no SDK Debug/Release macro switch applies.
- The release.config tests pin the `vst3-worker-debug` directory name (release.config.test.ts:64-231); that is a path, not behaviour.
So nothing found requires Debug; whether Debug-only runtime checks exist inside the VST3 SDK hosting code or plug-ins was not searched exhaustively.

### Run the VST3 set twice
1. **As packaged (Debug).** The normal package above.
2. **Throwaway Release worker, uncommitted.** Outside the repo:
   `cmake -S native -B /tmp/daw-vst3-release -DCMAKE_BUILD_TYPE=Release -DDAW_BUILD_PLUGIN_HOST=ON -DDAW_BUILD_AUDIO_HOST_MACOS=OFF -DBUILD_TESTING=OFF -DVST3_SDK_PATH:PATH=/Users/juan/Documents/vst3sdk-3.8.0 && cmake --build /tmp/daw-vst3-release --target daw-vst3-scanner daw-vst3-worker --parallel 4`
   Then, with the Debug package already built, replace only the worker and scanner **inside a copy** of the package (`cp -R "Crossplat DAW.app" /tmp/daw-release-worker.app`, copy the two binaries over the ones in `Contents/Resources`, then re-sign ad hoc with `codesign --force --sign - <file>` and the app so the fingerprint/codesign gates see a consistent bundle). The native manifest (generate-native-release-manifest.ts) records artifact hashes, so the manifest in the copy must be regenerated with `DAW_VST3_SCANNER_PATH`, `DAW_VST3_WORKER_PATH`, `DAW_AUDIO_HOST_PATH`, `DAW_NATIVE_ARTIFACT_MANIFEST_PATH` set (bun apps/desktop/generate-native-release-manifest.ts). If the app refuses the modified bundle, that refusal is a finding and the fallback is a second `bun run package` in a scratch worktree whose `release.config.ts` line 84 reads `Release` (never committed). Nothing in the repo is edited for this.
Compare the two on the same VST3 project: worker CPU, deadline misses, UI frames, instance count at first failure. Keep both labelled "Debug worker" or "Release worker" in every table.

## Drive it with an isolated profile
- Fuses: `EnableNodeCliInspectArguments: false`, `RunAsNode: false` (forge.config.ts:450-453) block Node inspector flags only. Chromium's `--remote-debugging-port` is not a Node flag; the repo's packaged acceptance tools already use it (tools/acceptance/track-freeze-packaged.ts:346, ruler-seek-packaged.ts:58) and so does contract/launch.ts. Read, not run.
- `launch()` passes `--user-data-dir=<temp profile>`, `DAW_DESKTOP_USER_DATA` and `DAW_CONTROL_AUTH_PATH`, so the installed app's data and settings are untouched. The single-instance lock (main.ts:322) is believed to be per user-data directory; close the installed app anyway.
- The harness session opener takes `--target desktop` (hooks commit): it reuses the same in-page scripts, interactions and frame code as the browser.

## Desktop-only measurements
- Native audio host as its own process (`daw-audio-host-macos`): CPU and memory from `interactions/process-parts.ts` (main, renderer, GPU, audio host, VST3 workers, scanner).
- Deadline misses, rejected blocks, processing p50/max and worklet faults from `host diagnostics-v2` through `contract/native-diagnostics.ts`, read before and after each run; the difference is what that run caused. Any miss, rejected block or worker crash fails the run, whatever the frames look like.
- Underruns: the diagnostics carry `rejectedBlocks` and `deadlineMisses`; whether a separate underrun counter exists is unverified.
- Time from Play to first sound: the harness's `play-press` interaction already reports `firstAudioMs` in the page; `contract/mac-play-after-load.ts` is the native-side method.
- Playback refused by a capacity limit is recorded as REFUSED, never as a pass; UI interactions still run (see README).

## VST3 projects (desktop only)
Insertion is through the Effects browser (public control cannot insert plug-ins), one instance per UI sequence (drive.addValhallaSupermassive): estimate 30-90 s per instance, unmeasured, so 60 instances take roughly 30-90 min and run last. Plug-ins: ValhallaSupermassive (installed in /Library/Audio/Plug-Ins/VST3), and the AE-08 test effect only if built (`DAW_BUILD_AE08_TEST_PLUGIN=ON`) and cataloged under the isolated profile. Mix 10/30/60 instances with built-ins; editor open/close; parameter automation; state save and reopen. Trust, scanner, fingerprint and worker-isolation gates stay on; a refusal is a finding. Whether 60 workers are allowed is unverified. The 64-node cap applies to these projects too, so a 60-instance project must stay within 63 channels.

## Run commands (hooks in interactions/)

```
# browser, a stress project (archive from stress/generate.ts)
bun tools/performance/interactions/run.ts --dist <client build> --out <abs dir> --spec ladder-060
# packaged desktop app (PERF_MAC_APP overrides the executable path)
bun tools/performance/interactions/run.ts --target desktop --out <abs dir> --spec ladder-060 [--archive-dir <dir>]
```

A project the limits table predicts is refused (e.g. `boundary-over-058`) records `audio.refused = 1` plus the app's message, runs the paused interactions only, and never passes the audio verdict.
Not yet covered: open time, trim, 20-clip selection drag, fader/knob while playing, device panels, undo/redo, 10-minute soak, and web underrun counters (needs a measurement-only build flag).
