import { loadavg } from "node:os"
import { cpuSeconds, ownedTree, processType, type ProcessRow } from "../baseline/stats"
import { readFootprintBytes } from "./footprint"
import { runCommand } from "./timeout"

// T3 Code and the agent session driving the run keep an otherwise idle Mac at about 1.3-1.6; the measured load is stored with every run.
export const maximumLoadAverage = 2

export const assertQuietMachine = (oneMinuteLoad: number) => {
  if (oneMinuteLoad > maximumLoadAverage) {
    throw new Error(`Refusing to measure: 1-minute load average is ${oneMinuteLoad.toFixed(2)} (limit ${maximumLoadAverage}). Stop builds, test suites and other agent sessions and retry.`)
  }

  return oneMinuteLoad
}

// PERF_SMOKE=1 skips the refusal so the harness itself can be debugged on a busy machine; such output is marked smoke and the gate rejects it.
export const smokeRun = Bun.env.PERF_SMOKE === "1"

export const currentLoad = () => loadavg()[0] ?? Number.POSITIVE_INFINITY

// Once at the start of a target's recording: waits (harness polling) up to maxWaitMs for the 1-minute average to fall to the
// limit, then refuses and says what the load was. Runs after that are judged by their foreign CPU instead.
export const quietLoadAverage = async (maxWaitMs = 600_000) => {
  const startedAt = performance.now()

  while (!smokeRun && currentLoad() > maximumLoadAverage && performance.now() - startedAt < maxWaitMs) await Bun.sleep(5000)

  return smokeRun ? currentLoad() : assertQuietMachine(currentLoad())
}

// Windows: one CIM query; times are in 100 ns units and the working set is in bytes.
const readWindowsProcessRows = async (): Promise<ProcessRow[]> => {
  const script = "Get-CimInstance Win32_Process | ForEach-Object { '{0}`t{1}`t{2}`t{3}`t{4}' -f $_.ProcessId,$_.ParentProcessId,$_.WorkingSetSize,($_.KernelModeTime+$_.UserModeTime),$_.CommandLine }"
  const { text: output } = await runCommand("powershell processes", ["powershell", "-NoProfile", "-NonInteractive", "-Command", script], { timeoutMs: 30_000 })

  return output.split(/\r?\n/).flatMap((line) => {
    const [pid, ppid, workingSet, time, ...command] = line.split("\t")

    return pid === undefined || ppid === undefined || !/^\d+$/.test(pid) ? [] : [{ pid: Number(pid), ppid: Number(ppid), rssKb: Number(workingSet) / 1024, cpuSeconds: Number(time) / 1e7, command: command.join("\t") }]
  })
}

export const readProcessRows = async (): Promise<ProcessRow[]> => {
  if (process.platform === "win32") return readWindowsProcessRows()
  const { text: output } = await runCommand("ps", ["ps", "-axo", "pid=,ppid=,rss=,time=,command="], { timeoutMs: 15_000 })

  return output.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line)

    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), rssKb: Number(match[3]), cpuSeconds: cpuSeconds(match[4] ?? ""), command: match[5] ?? "" }] : []
  })
}

// WindowServer composites the app's window, coreaudiod is its audio output and kernel_task is the kernel: their CPU is the product's, not a neighbour's.
const appSupportProcesses: readonly string[] = ["WindowServer", "coreaudiod", "kernel_task"]

// Executable name of a ps command line: the path before the first option, without its directories.
const commandName = (command: string) => command.split(/\s-/)[0]?.split("/").at(-1) ?? command

type ForeignProcess = { name: string; cpuPercent: number }

// CPU time delta of every process outside the trees rooted at rootPids (the app and the harness), as a percent of one core.
// Processes are grouped by executable name; top holds the five largest, largest first.
export const foreignCpuPercent = (start: readonly ProcessRow[], end: readonly ProcessRow[], rootPids: readonly number[], windowSeconds: number) => {
  const owned = new Set(rootPids.flatMap((rootPid) => ownedTree(end, rootPid).map((row) => row.pid)))
  const before = new Map(start.map((row) => [row.pid, row.cpuSeconds]))
  const byName = new Map<string, number>()

  for (const row of end) {
    const name = commandName(row.command)

    if (owned.has(row.pid) || appSupportProcesses.includes(name)) continue

    byName.set(name, (byName.get(name) ?? 0) + Math.max(0, row.cpuSeconds - (before.get(row.pid) ?? 0)) / windowSeconds * 100)
  }

  const contributors: ForeignProcess[] = [...byName].flatMap(([name, cpuPercent]) => cpuPercent > 0 ? [{ name, cpuPercent }] : [])

  return {
    percent: contributors.reduce((total, entry) => total + entry.cpuPercent, 0),
    top: contributors.toSorted((a, b) => b.cpuPercent - a.cpuPercent).slice(0, 5),
  }
}

export type ProcessFootprint = { pid: number; type: string; footprintMb: number }

// phys_footprint of every process in the tree rooted at rootPid; processes that exit between ps and footprint are skipped.
export const readTreeFootprints = async (rootPid: number): Promise<ProcessFootprint[]> => {
  const tree = ownedTree(await readProcessRows(), rootPid)

  const sizes = await Promise.all(tree.map(async (row) => ({ row, bytes: await readFootprintBytes(row.pid) })))

  return sizes.flatMap(({ row, bytes }) => bytes === null ? [] : [{ pid: row.pid, type: processType(row.command), footprintMb: bytes / 1024 ** 2 }])
}

export const sumFootprintMb = (processes: readonly ProcessFootprint[]) => processes.reduce((total, entry) => total + entry.footprintMb, 0)

export const footprintMbOfType = (processes: readonly ProcessFootprint[], type: string) => sumFootprintMb(processes.filter((entry) => entry.type === type))

// CPU time delta of every process in the tree over one window, as a percent of one core; a process that started inside the window counts from zero.
export const cpuPercentByType = (start: readonly ProcessRow[], end: readonly ProcessRow[], windowSeconds: number) => {
  const before = new Map(start.map((row) => [row.pid, row.cpuSeconds]))
  const byType: Record<string, number> = {}

  for (const row of end) {
    const type = processType(row.command)

    byType[type] = (byType[type] ?? 0) + (row.cpuSeconds - (before.get(row.pid) ?? 0)) / windowSeconds * 100
  }

  return { byType, total: Object.values(byType).reduce((total, value) => total + value, 0) }
}
