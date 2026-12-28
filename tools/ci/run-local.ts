#!/usr/bin/env bun
// Runs the repo's merge checks in order and stops at the first failure (with --keep-going it runs the rest too and lists
// the failed steps at the end): lint, typecheck (tools/typecheck.ts fails only
// on errors outside tools/tsc-baseline.txt), the wasm build the audio-engine tests read, tests per directory, native core.
// `bun run ci` runs every step; `bun run ci lint typecheck` runs only the named ones, in the order below.
// .github/workflows/ci.yml calls it that way, so the steps are listed here only.
import path from "node:path"
import { jobLimit } from "../jobs"

const root = path.resolve(import.meta.dir, "../..")

// *.browser.test.ts drive a real Chromium through agent-browser and are certification-side, not part of this gate.
// The 30 s timeout is for slow or loaded machines: bun's 5 s default is tight for the freeze-render tests.
const testDirectory = (directory: string) => {
  // Only src/lib is big enough to gain from worker processes.
  const workers = directory === "src/lib" ? [`--parallel=${jobLimit()}`] : []

  return ["bun", "run", "test", ...workers, "--timeout", "30000", "--path-ignore-patterns=**/*.browser.test.ts", `./${directory}/`]
}

const steps: { id: string, name: string, command: string[] }[] = [
  { id: "lint", name: "lint", command: ["bun", "run", "lint"] },
  { id: "typecheck", name: "typecheck", command: ["bun", "run", "typecheck"] },
  { id: "wasm", name: "wasm build", command: ["sh", "native/audio-core/scripts/build-wasm.sh"] },
  // The static entry graph budget; the first-open JS budget is a browser test (tools/performance/first-open-js.browser.test.ts).
  { id: "bundle", name: "bundle budget", command: ["sh", "-c", "bun run build && bun run perf:bundle"] },
  // apps/desktop has its own id because it needs macOS, unlike the other directories.
  ...["packages", "src/lib", "src/hooks", "src/components", "apps/desktop", "convex", "api"].map((directory) => ({ id: directory === "apps/desktop" ? "test-desktop" : "test", name: `test ${directory}`, command: testDirectory(directory) })),
  { id: "native", name: "native core", command: ["sh", "native/audio-core/scripts/test-native.sh"] },
]

const args = Bun.argv.slice(2)
const keepGoing = args.includes("--keep-going")
const requested = new Set(args.filter((arg) => arg !== "--keep-going"))
const ids = new Set(steps.map((step) => step.id))
const unknown = [...requested].filter((id) => !ids.has(id))

if (unknown.length > 0) {
  console.error(`Unknown step: ${unknown.join(", ")}. Steps: ${[...ids].join(", ")}`)
  process.exit(2)
}

const selected = requested.size === 0 ? steps : steps.filter((step) => requested.has(step.id))

const seconds = (since: number) => ((performance.now() - since) / 1000).toFixed(1)

// Tests only need a URL-shaped value; the test preload keeps them off the network.
const env = { ...process.env, VITE_CONVEX_URL: process.env.VITE_CONVEX_URL ?? "https://ci-placeholder.convex.cloud" }
const timings: string[] = []
const failed: string[] = []
const start = performance.now()

for (const step of selected) {
  console.log(`\n=== ${step.name} ===`)
  const stepStart = performance.now()
  const exitCode = await Bun.spawn(step.command, { cwd: root, env, stdout: "inherit", stderr: "inherit" }).exited

  timings.push(`${step.name}: ${seconds(stepStart)}s`)

  if (exitCode !== 0) {
    failed.push(`"${step.name}" (exit ${exitCode})`)

    if (!keepGoing) break
  }
}

if (failed.length > 0) {
  console.log(`\n${timings.join("\n")}\nFAIL at ${failed.join(", ")} after ${seconds(start)}s`)
  process.exit(1)
}

console.log(`\n${timings.join("\n")}\nPASS in ${seconds(start)}s`)
