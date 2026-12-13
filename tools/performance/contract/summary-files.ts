import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { summaryFile } from "./spec"

export const summaryNames = async (directory: string) => (await readdir(directory).catch(() => [])).filter((name) => /^summary-.*\.json$/.test(name))

// The directory itself and its direct subdirectories (before-1, before-2, ...) that hold summary-*.json, in name order.
export const summaryDirectories = async (parent: string) => {
  const children = (await readdir(parent, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => path.join(parent, entry.name)).toSorted()
  const candidates = [parent, ...children]
  const names = await Promise.all(candidates.map(summaryNames))

  return candidates.filter((_, index) => (names[index]?.length ?? 0) > 0)
}

export const readSummaries = async (directory: string) => Promise.all((await summaryNames(directory)).map(async (name) => summaryFile.parse(JSON.parse(await readFile(path.join(directory, name), "utf8")))))
