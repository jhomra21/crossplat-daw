// Turns a position in an unminified production chunk into the source file and line, through the build's source maps.
import { readFile } from "node:fs/promises"
import path from "node:path"
import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping"

const buildPrefix = /^(?:\.\.\/)*(?:private\/)?tmp\/perf-ix\/[^/]+\//
const moduleMarker = /^(?:\.\.\/)*(?:private\/)?tmp\/perf-ix\/[^/]+\/node_modules\//

export type Resolver = (url: string, line: number, column: number) => Promise<string>

// line is 1-based, column 0-based (the DevTools Protocol's lineNumber + 1).
export const makeResolver = (assetsDirectory: string): Resolver => {
  const maps = new Map<string, TraceMap | null>()

  const mapFor = async (url: string) => {
    const file = path.join(assetsDirectory, `${path.basename(new URL(url).pathname)}.map`)

    if (!maps.has(file)) maps.set(file, await readFile(file, "utf8").then((text) => new TraceMap(text), () => null))

    return maps.get(file) ?? null
  }

  return async (url, line, column) => {
    if (!url) return "(native)"

    if (!url.includes("/assets/")) return `${path.basename(url)}:${line}`
    const map = await mapFor(url)
    const original = map ? originalPositionFor(map, { line, column }) : null

    if (!original?.source || original.line === null) return `${path.basename(url)}:${line}`

    return `${original.source.replace(moduleMarker, "node_modules/").replace(buildPrefix, "")}:${original.line}`
  }
}
