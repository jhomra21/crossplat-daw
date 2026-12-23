// Splits memory and CPU of the app's process tree into the parts the brief asks for. The harness readers do the measuring; only the labels are new.
import type { ProcessFootprint } from "../contract/machine"

export const parts = ["main", "renderer", "gpu", "audio-host", "vst3-worker", "vst3-scanner", "other"] as const

export type Part = (typeof parts)[number]

// processType() gives the Chromium --type= name or the executable name. The native names come from apps/desktop/native-release-artifacts.ts and packages/plugin-host-protocol.
// In the browser the root process has no --type and is the browser itself, so "main" is the browser process there.
export const partOf = (type: string): Part => {
  if (type === "renderer") return "renderer"

  if (type === "gpu-process") return "gpu"

  if (type === "daw-audio-host-macos") return "audio-host"

  if (type === "daw-vst3-worker") return "vst3-worker"

  if (type === "daw-vst3-scanner") return "vst3-scanner"

  if (/crossplat|helium|chrome/i.test(type)) return "main"

  return "other"
}

const emptyParts = (): Record<Part, number> => ({ main: 0, renderer: 0, gpu: 0, "audio-host": 0, "vst3-worker": 0, "vst3-scanner": 0, other: 0 })

export const sumByPart = (entries: readonly { readonly type: string; readonly value: number }[]) => {
  const sums = emptyParts()

  for (const entry of entries) sums[partOf(entry.type)] += entry.value

  return sums
}

export const footprintByPart = (processes: readonly ProcessFootprint[]) => sumByPart(processes.map((entry) => ({ type: entry.type, value: entry.footprintMb })))

export const cpuByPart = (byType: Readonly<Record<string, number>>) => sumByPart(Object.entries(byType).map(([type, value]) => ({ type, value })))

export const workerCount = (processes: readonly ProcessFootprint[]) => processes.filter((entry) => partOf(entry.type) === "vst3-worker").length
