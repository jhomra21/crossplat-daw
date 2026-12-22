// Splits memory and CPU of the app's process tree into the parts the brief asks for. Reuses the harness readers; only the labels are new.
import { ownedTree } from "../baseline/stats"
import { cpuPercentByType, readProcessRows, readTreeFootprints } from "../contract/machine"

export const parts = ["main", "renderer", "gpu", "audio-host", "vst3-worker", "vst3-scanner", "other"] as const

export type Part = (typeof parts)[number]

// processType() gives the Chromium --type= name or the executable name. The native names come from apps/desktop/native-release-artifacts.ts and packages/plugin-host-protocol.
export const partOf = (type: string): Part => {
  if (type === "renderer") return "renderer"
  if (type === "gpu-process") return "gpu"
  if (type === "daw-audio-host-macos") return "audio-host"
  if (type === "daw-vst3-worker") return "vst3-worker"
  if (type === "daw-vst3-scanner") return "vst3-scanner"
  if (/crossplat/i.test(type)) return "main"

  return "other"
}

const fold = (byType: Readonly<Record<string, number>>): Record<Part, number> => {
  const sums: Record<Part, number> = { main: 0, renderer: 0, gpu: 0, "audio-host": 0, "vst3-worker": 0, "vst3-scanner": 0, other: 0 }

  for (const [type, value] of Object.entries(byType)) sums[partOf(type)] += value

  return sums
}

export const sampleParts = async (rootPid: number, windowMs: number, work: () => Promise<void>) => {
  const start = ownedTree(await readProcessRows(), rootPid)

  await work()
  const end = ownedTree(await readProcessRows(), rootPid)
  const cpu = cpuPercentByType(start, end, windowMs / 1000)
  const memory = await readTreeFootprints(rootPid)

  return {
    cpuPercent: fold(cpu.byType),
    footprintMb: fold(memory.reduce<Record<string, number>>((byType, entry) => ({ ...byType, [entry.type]: (byType[entry.type] ?? 0) + entry.footprintMb }), {})),
    workerCount: memory.filter((entry) => partOf(entry.type) === "vst3-worker").length,
  }
}
