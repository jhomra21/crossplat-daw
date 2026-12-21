<div align="center">

<a href="https://crossplat-daw.jhonra121.workers.dev">
  <img src="public/about/og.jpg" alt="Crossplat DAW: an arrangement of drums, bass, keys, lead and pluck tracks, with the asset browser on the left and the mixer on the right." width="100%" />
</a>

<p><strong>Make music in your browser or on your Mac.</strong><br />
Arrange audio and MIDI clips, play the built-in instruments, shape the sound with effects and mix.<br />
Share a cloud project and edit it with friends in real time. The Mac app adds VST3 plug-ins.</p>

<p><strong>Download</strong> the Mac app for Apple Silicon (signed and notarized): <a href="https://github.com/jhomra21/crossplat-daw/releases/latest/download/Crossplat-DAW-arm64.dmg">Crossplat-DAW-arm64.dmg</a>. All builds are on the <a href="https://github.com/jhomra21/crossplat-daw/releases">releases page</a>.</p>

<p>
  <a href="https://crossplat-daw.jhonra121.workers.dev"><img src="https://shieldcn.dev/badge/runs%20in-browser%20%2B%20macOS.svg?logo=lu:Globe&amp;mode=light&amp;valueColor=10b981" alt="Runs in the browser and on macOS" /></a>
  <a href="./docs/native-vst3.md"><img src="https://shieldcn.dev/badge/VST3-macOS%20app.svg?logo=lu:Plug&amp;mode=light&amp;valueColor=10b981" alt="VST3 plug-ins in the Mac app" /></a>
  <a href="https://crossplat-daw.jhonra121.workers.dev/about"><img src="https://shieldcn.dev/badge/collaboration-realtime.svg?logo=lu:Users&amp;mode=light&amp;valueColor=10b981" alt="Realtime collaboration on cloud projects" /></a>
  <a href="./package.json"><img src="https://shieldcn.dev/badge/license-MIT.svg?logo=lu:Scale&amp;mode=light&amp;valueColor=10b981" alt="MIT license" /></a>
</p>

<p>
  <a href="https://www.solidjs.com"><img src="https://shieldcn.dev/badge/SolidJS-UI.svg?logo=solid&amp;variant=secondary&amp;mode=dark" alt="SolidJS" /></a>
  <a href="https://www.convex.dev"><img src="https://shieldcn.dev/badge/Convex-realtime.svg?logo=convex&amp;variant=secondary&amp;mode=dark" alt="Convex" /></a>
  <a href="https://workers.cloudflare.com"><img src="https://shieldcn.dev/badge/Cloudflare-Workers.svg?logo=cloudflare&amp;variant=secondary&amp;mode=dark" alt="Cloudflare Workers" /></a>
  <a href="https://www.electronjs.org"><img src="https://shieldcn.dev/badge/Electron-desktop.svg?logo=electron&amp;variant=secondary&amp;mode=dark" alt="Electron" /></a>
  <a href="./docs/native-vst3.md"><img src="https://shieldcn.dev/badge/C%2B%2B-native%20audio.svg?logo=cplusplus&amp;variant=secondary&amp;mode=dark" alt="C++ native audio" /></a>
  <a href="https://developer.mozilla.org/docs/Web/API/Web_Audio_API"><img src="https://shieldcn.dev/badge/Web%20Audio-API.svg?logo=lu:AudioWaveform&amp;variant=secondary&amp;mode=dark" alt="Web Audio API" /></a>
</p>

<p>
  <a href="https://crossplat-daw.jhonra121.workers.dev"><strong>Open the app</strong></a> ·
  <a href="https://crossplat-daw.jhonra121.workers.dev/about"><strong>About</strong></a> ·
  <a href="https://crossplat-daw.jhonra121.workers.dev/devices"><strong>Devices</strong></a> ·
  <a href="#develop"><strong>Develop</strong></a> ·
  <a href="#docs"><strong>Docs</strong></a>
</p>

</div>

## Why Crossplat DAW

- **Arrangement like Ableton.** Clips sit on a grid. You drag, split, duplicate and loop them, set the tempo, turn on a metronome and zoom into any part of the song.
- **Instruments that ship with the app.** Synth, Sampler, Drum Rack, Granular and an Arpeggiator. You can record MIDI and edit the notes without installing anything.
- **Effects for the mix.** EQ Eight, compressor, delay, reverb and more. [Browse every device](https://crossplat-daw.jhonra121.workers.dev/devices).
- **Play together.** Put a project in the cloud, send a share link, and everyone sees clip, loop and mixer edits as they happen. The project has its own chat, and you can remove anyone's access at any time.
- **Browser first, Mac when you need VST3.** The Mac app hosts VST3 plug-ins. In the browser, tracks that use one are dimmed and stay silent, and your project is not changed.
- **Local by default.** Local projects live in your browser's storage. Nothing goes to the cloud until you make a cloud project.
- **Scriptable.** An agent or script can read and edit a project through a CLI, an MCP server or an SDK. See [project control](#docs).

## What you can do

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="https://crossplat-daw.jhonra121.workers.dev/about"><img src="public/about/clips.webp" alt="MIDI clips on the arrangement, with the loop brace and locators above them." /></a>
      <br /><strong>Arrange clips.</strong> Audio and MIDI on a grid, with loops and section locators.
    </td>
    <td width="50%" valign="top">
      <a href="https://crossplat-daw.jhonra121.workers.dev/about"><img src="public/about/midi.webp" alt="The Synth device above the MIDI note editor." /></a>
      <br /><strong>Play and sketch.</strong> Synth, Sampler, Drum Rack, Granular and the Arpeggiator, with a piano-roll note editor.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="https://crossplat-daw.jhonra121.workers.dev/devices"><img src="public/about/effects.webp" alt="The EQ Eight and Delay devices in the device chain of a track." /></a>
      <br /><strong>Shape the sound.</strong> Cut low end with EQ, then add delay or reverb for space.
    </td>
    <td width="50%" valign="top">
      <a href="https://crossplat-daw.jhonra121.workers.dev/about"><img src="public/about/collaboration.webp" alt="The project chat with three messages and the message box." /></a>
      <br /><strong>Work together.</strong> Chat inside the project while you both edit it.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="https://crossplat-daw.jhonra121.workers.dev/about"><img src="public/about/projects.webp" alt="The project settings with the Copy share link button and a member who has viewer access." /></a>
      <br /><strong>Share a cloud project.</strong> Copy the link, give people viewer access, remove them when you are done.
    </td>
    <td width="50%" valign="top">
      <a href="https://crossplat-daw.jhonra121.workers.dev/about"><img src="public/about/desktop.webp" alt="The device browser listing the built-in effects beside the arrangement, above the Drum Rack in the open device chain." /></a>
      <br /><strong>Browser or Mac.</strong> The built-in effects and instruments need no plug-ins. The Mac app adds VST3.
    </td>
  </tr>
</table>

## Quick start

**In the browser.** Open the [live app](https://crossplat-daw.jhonra121.workers.dev), choose Get started and sign in. The [about page](https://crossplat-daw.jhonra121.workers.dev/about) shows what is inside.

**On the Mac.** Download the [signed DMG](https://github.com/jhomra21/crossplat-daw/releases/latest/download/Crossplat-DAW-arm64.dmg) for Apple Silicon. The app needs macOS 13 or newer. To run from source instead, see [Develop](#develop). The release steps are in [docs/desktop-release.md](docs/desktop-release.md).

## Develop

```sh
git clone https://github.com/jhomra21/crossplat-daw.git
cd crossplat-daw
bun install
cp example.env .env
```

Fill in only the variables the task needs, and never commit credentials. Cloud work needs the Convex and Cloudflare credentials. Browser-only work does not.

```sh
bun run dev                       # the web app
cd apps/desktop && bun run start  # the Electron app, with native audio on macOS
bun run ci                        # lint, typecheck, wasm build, tests and native core tests
```

`bun run ci` needs CMake and Emscripten on your PATH. Install Emscripten through emsdk at the version in [native/emscripten-version.txt](native/emscripten-version.txt), not Homebrew (`git clone https://github.com/emscripten-core/emsdk.git ~/emsdk && cd ~/emsdk && ./emsdk install <version> && ./emsdk activate <version>`), and run `source ~/emsdk/emsdk_env.sh` in the shell before building; on Windows use `emsdk.bat` and `emsdk_env.bat` the same way. `build-wasm.sh` fails when `emcc` reports another version. Native VST3 work also needs macOS and the VST3 SDK, as described in [docs/native-vst3.md](docs/native-vst3.md).

**On Windows.** The native core builds with clang and Ninja (it uses GCC/Clang extensions), and the build and CI scripts run under Git Bash's `sh`. Install LLVM (clang, lld), CMake 3.20 or newer, Ninja, the Windows SDK and the MSVC build tools (Visual Studio Build Tools, "Desktop development with C++"), Git for Windows, Node, Bun and the Emscripten SDK. Put `C:\Program Files\Git\usr\bin` on PATH so `sh` resolves, and run `emsdk_env.bat` before `bun run ci`. The build script adds `C:\Program Files\LLVM\bin` itself and uses the `audio-core-debug-windows` preset in `native/CMakePresets.json`.

<details>
<summary><strong>Names that stay on purpose</strong></summary>

<br />

The project used to be called DAW Browser Convex. These identifiers keep the old name, because changing them would change the app's identity, hide stored data or break tokens.

- The macOS bundle id `dev.jhomra21.browserdaw`.
- The user data folder `~/Library/Application Support/daw-browser`.
- The `@daw-browser/*` workspace package names.
- The Convex JWT audience `daw-browser-convex`, used by `api/convex-auth.ts` and `convex/auth.config.ts`.

The display name lives in [`apps/desktop/product.ts`](apps/desktop/product.ts). See [docs/desktop-release.md](docs/desktop-release.md).

</details>

<details>
<summary><strong>Where things run</strong></summary>

<br />

| Target | What it owns |
| --- | --- |
| Browser and local projects | The SolidJS editor, timeline state, IndexedDB history, OPFS media, Web Audio playback and DSP, recording, waveforms, built-in processors, and MediaBunny import and export. |
| Cloud projects | Sign-in, Convex realtime state, sharing, R2 assets, backups, exports and project control. |
| Electron desktop | Local project mounting, host control, transport, diagnostics, native import and export, CoreAudio and VST3. |
| Agents and external tools | Project discovery and edits through the control SDK, CLI, MCP, JSONL, REST or the desktop client. |

The browser and cloud targets never load native VST3 binaries.

</details>

<details>
<summary><strong>Project control and automation</strong></summary>

<br />

Every project change goes through one operation catalog: `project.list`, `project.current`, `control.capabilities`, `control.snapshot`, `control.preview`, `control.requestApproval`, `control.commit`, `control.history` and `control.recoveries`. `project.current` exists only on desktop because it refers to the mounted local project.

A write follows this order.

```text
project discovery -> capabilities -> snapshot -> preview
  -> approval if preview requires it
  -> commit with an idempotency key -> fresh snapshot or history
```

If a commit returns `revision-conflict`, fetch a new snapshot and rebuild the request. Do not retry the stale one. Capabilities and snapshots use the V2 representation, and mutation, approval, history and recovery requests keep their V1 envelope. The capabilities object decides what a client may do, not the UI labels. Cloud capabilities currently advertise 49 project action kinds; desktop adds `external-plugin.parameters.set`.

Public entry points:

- `@daw-browser/control-sdk` with `createCanonicalControlClient` and `createJsonlRpcAdapter`
- `@daw-browser/control-sdk/desktop` with `connectDesktopControl`
- the `daw-control` CLI
- `@daw-browser/control-mcp`
- Worker routes under `/api/control`

Use these clients instead of editing Convex rows, IndexedDB records or native host state. The repository also has three Factory skills for agents: [`daw-project-control`](.factory/skills/daw-project-control/SKILL.md), [`daw-desktop-runtime`](.factory/skills/daw-desktop-runtime/SKILL.md) and [`daw-vst3`](.factory/skills/daw-vst3/SKILL.md). The full action list and request examples are in [docs/agent-control.md](docs/agent-control.md), and ownership and transports are in [docs/control-platform.md](docs/control-platform.md).

</details>

<details>
<summary><strong>VST3 on the Mac</strong></summary>

<br />

The Mac app scans the standard VST3 folders after you acknowledge trust once. Before a plug-in loads, the app checks its bundle path, quarantine state, code signature, arm64 support, scanner result, fingerprints and bus layout.

Playback and editor windows run in separate native processes, which helps contain a crash. That is a crash boundary, not a security sandbox. VST3 plug-ins are native code with your user's permissions, so load only plug-ins you trust.

Public control can read plug-in instances and parameters (`host.vst.instances`, `host.vst.parameters`) and set a parameter with `external-plugin.parameters.set` when local capabilities include it. It cannot insert or remove plug-ins, run the scanner or control worker processes. Read [docs/native-vst3.md](docs/native-vst3.md) before changing the native plug-in path.

</details>

<details>
<summary><strong>Architecture and packages</strong></summary>

<br />

```text
SolidJS UI / agent / CLI / MCP
            |
       ControlClient
            |
       ControlInvoker
       /     |     \
     HTTP  Desktop  Direct
       \     |     /
        ControlHandler
            |
        control-core
            |
      project authority
```

The native audio path is separate from project semantics.

```text
Electron renderer -> Electron main and preload -> native audio host
                                                    |-- scanner
                                                    |-- playback workers
                                                    '-- editor workers
```

| Package | Job |
| --- | --- |
| `@daw-browser/control` | Versioned control schemas, actions, snapshots, recoveries and operation IDs. |
| `@daw-browser/control-core` | Planning, projection, MIDI resolution and recovery ordering. |
| `@daw-browser/control-sdk` | TypeScript client, REST client, JSONL adapter and desktop client. |
| `@daw-browser/control-cli` | The `daw-control` command, OAuth credentials and MCP startup. |
| `@daw-browser/control-mcp` | MCP tools for project control and desktop runtime operations. |
| `@daw-browser/desktop-protocol` | Desktop framing, authenticated socket client and runtime operation schemas. |
| `@daw-browser/plugin-host-protocol` | VST worker startup, control, transport, state and editor protocol. |
| `@daw-browser/external-plugins` | Shared external-plugin metadata and control schemas. |
| `@daw-browser/audio-engine` | Browser scheduling, mixing, effects, metering and MediaBunny export. |
| `@daw-browser/audio-core-contract` | Shared native and WASM audio-core contracts. |
| `@daw-browser/audio-core-wasm` | The WASM audio core. |
| `@daw-browser/timeline-core` | Timeline types, clip placement, routing, fades and time mapping. |
| `@daw-browser/waveforms` | Waveform peaks, persistence, resampling and rendering. |
| `@daw-browser/shared` | Project, media, timeline and routing schemas shared across runtimes. |

</details>

<details>
<summary><strong>Stack and repository layout</strong></summary>

<br />

| Area | Technology |
| --- | --- |
| UI | SolidJS, Tailwind CSS v4, Kobalte, TanStack Router |
| Local data | Solid signals and stores, TanStack Solid Query, IndexedDB, OPFS |
| Audio | Web Audio API, MediaBunny, native and WASM audio-core packages |
| Cloud | Hono on Cloudflare Workers, Convex, Better Auth, R2, D1, KV |
| Desktop | Electron, C++, CMake, CoreAudio, VST3 SDK |
| Tooling | Bun, TypeScript, Vite, Wrangler, Oxlint, Knip |

```text
api/                     Worker routes and auth
convex/                  Convex schema and project data functions
apps/desktop/            Electron main, preload, packaging and native orchestration
packages/                Shared packages for control, audio, timeline and protocols
src/                     SolidJS app and local and cloud adapters
native/                  Audio hosts, VST scanner and workers, native tests
docs/                    Architecture and operating docs
acceptance-reports/      Packaged and runtime evidence
implementation-trackers/ Historical implementation notes
.factory/skills/         Repo-scoped Factory skills
```

</details>

<details>
<summary><strong>Checks</strong></summary>

<br />

`bun run ci` runs everything below in order and stops at the first failure. You can also run the pieces yourself.

```sh
bun run lint
bun run test:anti-slop
bun run typecheck
bun run test
bun run test:control-platform
bun run test:control-compat
bun run build
```

Use `bun run test`, not a bare `bun test`. The script passes `--conditions=browser`, and without it many Solid suites fail. The merge certification for PR #47 and the packaged Electron run with a real VST3 plug-in are in the [acceptance report](acceptance-reports/control-platform-runtime-2026-08-20.md).

</details>

<details>
<summary><strong>Current limits</strong></summary>

<br />

- Native VST3 runs only in the macOS desktop app, on Apple Silicon.
- Public control cannot insert or remove plug-ins, control editor windows or control worker processes.
- Native mixdown has packaged real-VST evidence for mixed VST3, track mixer and built-in processor automation. Unsupported targets fail closed.
- Live automation re-enable without a stopped transport passes source and coordinator tests, but packaged real-VST feedback and resumption are not certified.
- Cloud JSONL process transport is not implemented.
- External extension packages and arbitrary DSP or package loading are not implemented.
- VST worker processes do not make untrusted plug-ins safe.

</details>

## Docs

- [Control platform architecture](docs/control-platform.md)
- [Agent control manual](docs/agent-control.md)
- [Native VST3 architecture](docs/native-vst3.md)
- [Mac app release process](docs/desktop-release.md)

## License

MIT. See [`package.json`](./package.json).
