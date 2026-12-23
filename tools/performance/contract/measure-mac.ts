#!/usr/bin/env bun
// macOS contract run: the packaged Electron app with a private profile; transport and diagnostics through the control CLI.
// Usage: bun tools/performance/contract/measure-mac.ts --out <absolute dir> [--fixture 30-track|devices|both] [--runs N] [--sets N] [--set-name before]
// Build first: VST3_SDK_PATH=<sdk> bun run package (apps/desktop) and bun run build (packages/control-cli).
// The devices fixture also adds ValhallaSupermassive through the Effects browser, so that VST3 must be installed and trusted-scannable.
import path from "node:path"
import { z } from "zod"
import { evaluate } from "../profile/cdp"
import { addValhallaSupermassive, marksNamed, readMarks } from "./drive"
import { launch } from "./launch"
import { readDiagnostics, readDiagnosticsOnceUp } from "./native-diagnostics"
import { recordTarget, type Adapter } from "./measure-core"
import { commitsAfterOpen, dashboardCommitStamp, readyStamp, sessionCommitStamps, waitForStamp } from "./ready-stamp"
import { argumentValue, fixtures, recordingOptions, root } from "./spec"

const out = argumentValue("--out", "")
const executable = Bun.env.PERF_MAC_APP ?? path.join(root, "apps/desktop/out/Crossplat DAW-darwin-arm64/Crossplat DAW.app/Contents/MacOS/Crossplat-DAW")

if (!path.isAbsolute(out)) throw new Error("--out must be an absolute directory.")

const readySchema = z.number()

const main = async () => {
  const adapter: Adapter = {
    target: "mac",
    open: async ({ fixture }) => {
      const launched = await launch({
        executable,
        args: ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"],
        env: { ...process.env, DAW_BENCHMARK_STARTUP_TRACE: "1" },
        profilePrefix: "dawperf-mac-",
        profileArgument: (profile) => `--user-data-dir=${profile}`,
      })

      return {
        launched,
        rootUrl: "daw://app/",
        urlPrefix: "daw://app/",
        attachAndLoad: async () => {
          const cdp = await launched.attachPage("daw://app/")
          await cdp.send("Page.enable")

          return cdp
        },
        afterImport: async (cdp) => {
          if (fixture !== "devices") return
          const label = z.string().parse(await evaluate(cdp, "document.querySelector('[aria-label^=\"Select track \"]')?.getAttribute('aria-label')"))
          await addValhallaSupermassive(cdp, label)
        },
        // The first native session commit after the open mark that holds all of the fixture's tracks: the whole graph is published to the audio host and the paused preview is prepared.
        readyEpochMs: async (_cdp, openStartEpochMs) => readySchema.parse(await waitForStamp(() => readyStamp(sessionCommitStamps(launched.output()), openStartEpochMs, fixtures[fixture].tracks), { timeoutMs: 120_000, message: "The native session never committed all of the project's tracks after it opened." })),
        commitsAfterOpen: (openStartEpochMs) => commitsAfterOpen(sessionCommitStamps(launched.output()), openStartEpochMs),
        // The dashboard commits its own session about 40-80 ms after landing-ready. Opening before that commit lands would let it be taken for the project's ready stamp.
        awaitDashboardCommit: async (cdp) => {
          const landing = marksNamed(await readMarks(cdp), "daw:landing-ready").at(-1)

          if (!landing) throw new Error("The landing-ready mark was not recorded.")
          await waitForStamp(() => dashboardCommitStamp(sessionCommitStamps(launched.output()), landing.epochMs), { timeoutMs: 30_000, message: "The dashboard never committed its session after landing-ready." })
        },
        beforePlay: async () => ({ ...(await readDiagnosticsOnceUp(launched.profile)) }),
        afterPlayStart: async () => ({}),
        afterWindow: async (_cdp, state) => {
          const before = state.before
          const after = await readDiagnostics(launched.profile)

          return {
            deadlineMisses: after.deadlineMisses - (before.deadlineMisses ?? 0),
            rejectedBlocks: after.rejectedBlocks - (before.rejectedBlocks ?? 0),
            workletFaults: after.workletFaults - (before.workletFaults ?? 0),
            callbackP50Ns: after.callbackP50Ns,
            callbackMaxNs: after.callbackMaxNs,
            callbackObservations: after.observations,
          }
        },
        close: () => launched.quit(),
      }
    },
  }

  await recordTarget(adapter, recordingOptions(out))
}

await main()
