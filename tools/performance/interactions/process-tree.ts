// Memory and CPU of the browser's whole process tree, on macOS and Windows. The two systems measure memory differently
// (macOS phys_footprint, Windows private working set); a result records which, and numbers are never compared across systems.
import { z } from "zod"
import { ownedTree, processType } from "../baseline/stats"
import { cpuPercentByType, readProcessRows, readTreeFootprints, sumFootprintMb, type ProcessFootprint } from "../contract/machine"
import { runCommand } from "../contract/timeout"

export const memoryKind = process.platform === "win32" ? "privateWorkingSet" : "footprint"

const counterSchema = z.union([z.array(z.object({ IDProcess: z.number(), WorkingSetPrivate: z.number() })), z.object({ IDProcess: z.number(), WorkingSetPrivate: z.number() }).transform((row) => [row])])

const readPrivateWorkingSets = async (rootPid: number): Promise<ProcessFootprint[]> => {
  const script = "Get-CimInstance Win32_PerfRawData_PerfProc_Process | Select-Object IDProcess,WorkingSetPrivate | ConvertTo-Json -Compress"
  const { text } = await runCommand("powershell private working set", ["powershell", "-NoProfile", "-NonInteractive", "-Command", script], { timeoutMs: 30_000 })
  const counters = new Map(counterSchema.parse(JSON.parse(text)).map((row) => [row.IDProcess, row.WorkingSetPrivate]))

  return ownedTree(await readProcessRows(), rootPid).flatMap((row) => {
    const bytes = counters.get(row.pid)

    return bytes === undefined ? [] : [{ pid: row.pid, type: processType(row.command), footprintMb: bytes / 1024 ** 2 }]
  })
}

export const readTreeMemory = async (rootPid: number) => {
  const processes = process.platform === "win32" ? await readPrivateWorkingSets(rootPid) : await readTreeFootprints(rootPid)

  return { totalMb: sumFootprintMb(processes), processes }
}

// CPU of the tree between two ps/CIM snapshots, percent of one core.
export const treeCpu = async (rootPid: number, windowMs: number, work: () => Promise<void>) => {
  const start = ownedTree(await readProcessRows(), rootPid)

  await work()
  const end = ownedTree(await readProcessRows(), rootPid)

  return cpuPercentByType(start, end, windowMs / 1000)
}
