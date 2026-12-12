# Crossplat DAW

Crossplat DAW is a local-first digital audio workstation with Ableton-style interaction. It runs in the browser and as a Mac app. Projects can stay on your machine or be shared as cloud projects with realtime collaboration.

Live site: <https://crossplat-daw.jhonra121.workers.dev> (the old `daw-browser-convex.jhonra121.workers.dev` address is retired).

## Web and Mac app

| | Web | Mac app |
| --- | --- | --- |
| Editor | SolidJS editor, Web Audio engine and DSP, MediaBunny import and export | Same editor in Electron |
| Audio | Web Audio API, WASM audio core | Native CoreAudio host |
| Plugins | Built-in instruments and effects only | Built-in devices plus VST3 |
| Projects | Local (IndexedDB, OPFS) or cloud | Local or cloud |
| Platforms | Modern browsers | macOS 13+, Apple Silicon (arm64) |

VST3 plugins run only in the Mac app. They are native code with the desktop user's authority, so load only plugins you trust. The Mac app is distributed as a notarized DMG; see [docs/desktop-release.md](docs/desktop-release.md). Windows support is planned after the next launch.

Cloud projects use Convex (realtime state), Cloudflare Workers with Hono (API), R2 (assets), D1 and KV (auth), and Better Auth.

## Run locally

Requires [Bun](https://bun.sh).

```sh
git clone https://github.com/jhomra21/crossplat-daw.git
cd crossplat-daw
bun install
cp example.env .env   # Convex settings; fill only what the task needs
bun run dev           # Vite dev server on port 3000
```

`bun run build` builds the web app. It first validates the checked-in WASM audio core (`public/audio-core/`); rebuild that artifact with `bun run build:portable-wasm`, which needs CMake and Emscripten.

Mac app in development (macOS, CMake, and the Steinberg VST3 SDK):

```sh
cd apps/desktop
VST3_SDK_PATH=/path/to/vst3sdk bun run start
```

`bun run start` rebuilds the native scanner, plugin worker, and audio host first. Packaging and release steps are in [docs/desktop-release.md](docs/desktop-release.md).

## Checks

`bun run ci` is the merge gate. There is no hosted CI, so run it locally before opening or merging a PR. It runs lint, typecheck, the WASM build, the tests per directory (browser tests excluded), and the native core tests, and stops at the first failure. See [tools/ci/run-local.ts](tools/ci/run-local.ts).

```sh
bun run ci
bun run test <paths>   # a single suite; bare `bun test` misses the browser export condition
```

Certification (mutation arms, fuzz seeds, and real-browser tests) is separate and runs through [tools/certification/fast-cert.ts](tools/certification/fast-cert.ts).

## Repository layout

```text
src/                     SolidJS app: routes, components, hooks, local and cloud adapters
api/                     Cloudflare Worker (Hono): auth, control routes, uploads
convex/                  Convex schema and project data functions
apps/desktop/            Electron main, preload, packaging, native orchestration
packages/                @daw-browser/* workspace packages: control, audio engine, protocols, timeline, waveforms
native/                  C++ audio core, macOS audio host, VST3 scanner and workers
tools/                   CI runner, certification, acceptance and performance harnesses
docs/                    Current architecture and operating docs
plans/                   Planned engineering work
acceptance-reports/      Historical runtime evidence
implementation-trackers/ Historical implementation notes
.factory/skills/         Repo-scoped Factory skills for project control, desktop runtime, and VST3
```

## Project control

Agents and external tools read and change projects through one operation catalog: `project.list`, `control.capabilities`, `control.snapshot`, `control.preview`, `control.requestApproval`, `control.commit`, `control.history`, `control.recoveries`, and, on desktop only, `project.current`. A write is: capabilities, snapshot, preview, approval if required, commit with an idempotency key, then a fresh snapshot. On `revision-conflict`, rebuild the request from a new snapshot instead of retrying it.

Clients: `@daw-browser/control-sdk`, the `daw-control` CLI, `@daw-browser/control-mcp`, and the Worker routes under `/api/control`. Cloud capabilities list 49 action kinds; desktop adds `external-plugin.parameters.set`. The capabilities a client receives decide what it may do.

- [docs/control-platform.md](docs/control-platform.md): ownership and transports
- [docs/agent-control.md](docs/agent-control.md): action inventory and request examples

## Docs

- [docs/control-platform.md](docs/control-platform.md) and [docs/agent-control.md](docs/agent-control.md): project control
- [docs/native-vst3.md](docs/native-vst3.md): VST3 scanning, trust, workers, and packaged-artifact gates
- [docs/desktop-release.md](docs/desktop-release.md): Mac signing, notarization, publishing, and auto-update
- [docs/track-freeze.md](docs/track-freeze.md), [docs/tempo.md](docs/tempo.md), [docs/undo-scope.md](docs/undo-scope.md): feature behavior and research
- [docs/ableton-ui-reference/README.md](docs/ableton-ui-reference/README.md): Ableton screenshots used as layout references
- [docs/changes/2026-08-26-model-independent-control-platform.md](docs/changes/2026-08-26-model-independent-control-platform.md): record of the control-platform merge
- [AGENTS.md](AGENTS.md): coding rules for contributors and agents

## Names kept from before the rename

The project was called DAW Browser Convex. These identifiers keep the old name on purpose, because changing them would change identity, stored data, or tokens:

- Mac bundle id `dev.jhomra21.browserdaw`: changing it changes the macOS app identity, keychain items, and update channel.
- User data folder `daw-browser` (`~/Library/Application Support/daw-browser`): renaming it would hide existing local projects and settings.
- `@daw-browser/*` workspace package names.
- Convex JWT audience `daw-browser-convex`, used by `api/convex-auth.ts` and `convex/auth.config.ts`.

## Current limits

- Native VST3 runs only in the Mac app (Apple Silicon, macOS 13+). There is no Windows or Intel build yet.
- Public control does not expose arbitrary plugin insertion, removal, editor control, or worker process control.
- Cloud JSONL process transport, external extension packages, and arbitrary DSP loading are not implemented.
- VST worker processes isolate crashes. They do not make untrusted plugins safe.
- `wrangler.jsonc` and the packaged app's API base URL (`apps/desktop/vite.renderer.config.ts`) still name the old Worker address until the move to the new one is done in code.

## License

MIT. See `package.json`.
