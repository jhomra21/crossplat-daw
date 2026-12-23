// Audio counters next to the frame times, from sources the production app already exposes.
// Desktop: the native host's own counters (deadline misses, rejected blocks, callback time) through the control CLI, read as the change over the run.
// Web: no source is read yet. AudioContext.renderCapacity (average/peak load, underrun ratio) is only present in some browsers and the app keeps just average and peak,
// so an underrun count needs a measurement-only build flag; see stress/DESKTOP.md.
import { readDiagnosticsOnceUp } from "../contract/native-diagnostics"
import type { Health } from "./launch-run"

export const desktopHealth: Health = {
  installScript: "",
  begin: async (session) => {
    const before = await readDiagnosticsOnceUp(session.profile)

    return async () => {
      const after = await readDiagnosticsOnceUp(session.profile)

      return {
        "audio.deadlineMisses": after.deadlineMisses - before.deadlineMisses,
        "audio.rejectedBlocks": after.rejectedBlocks - before.rejectedBlocks,
        "audio.workletFaults": after.workletFaults - before.workletFaults,
        "audio.callbackP50Ms": after.callbackP50Ns / 1e6,
        "audio.callbackMaxMs": after.callbackMaxNs / 1e6,
      }
    }
  },
}
