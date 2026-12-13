import { runCommand } from "./timeout"

const units = new Map([["B", 1], ["KB", 1024], ["MB", 1024 ** 2], ["GB", 1024 ** 3]])

// `footprint` prints macOS phys_footprint, the number Activity Monitor calls Memory; ps RSS counts shared pages repeatedly.
export const parseFootprintBytes = (output: string) => {
  const match = /Footprint:\s+([\d.]+)\s+([KMG]?B)\b/.exec(output)
  const unit = match?.[2] === undefined ? undefined : units.get(match[2])

  return match?.[1] === undefined || unit === undefined ? null : Number(match[1]) * unit
}

// A process that exits before it is read prints no footprint line (null); one that never answers hits the bound.
export const readFootprintBytes = async (pid: number) => (
  parseFootprintBytes((await runCommand(`footprint -p ${pid}`, ["footprint", "-p", String(pid)], { timeoutMs: 20_000 })).text)
)
