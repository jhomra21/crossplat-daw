// Self and total time per function from a .cpuprofile, named by source file and line.
import type { Resolver } from "./source-names"

type ProfileNode = { id: number; callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number }; children?: number[] }

export type CpuProfile = { nodes: ProfileNode[]; samples: number[]; timeDeltas: number[] }

export type FunctionTime = { readonly name: string; readonly ms: number; readonly percent: number }

export const summarizeCpuProfile = async (profile: CpuProfile, resolve: Resolver, limit = 25) => {
  const parents = new Map<number, number>()
  const byId = new Map<number, ProfileNode>()

  for (const node of profile.nodes) {
    byId.set(node.id, node)

    for (const child of node.children ?? []) parents.set(child, node.id)
  }

  const keys = new Map<number, string>()

  for (const node of profile.nodes) {
    const frame = node.callFrame

    keys.set(node.id, `${frame.functionName || "(anonymous)"} @ ${await resolve(frame.url, frame.lineNumber + 1, frame.columnNumber)}`)
  }

  const selfByNode = new Map<number, number>()

  profile.samples.forEach((id, index) => selfByNode.set(id, (selfByNode.get(id) ?? 0) + (profile.timeDeltas[index] ?? 0)))
  const self = new Map<string, number>()
  const total = new Map<string, number>()
  let busy = 0
  let idle = 0

  for (const [id, microseconds] of selfByNode) {
    const key = keys.get(id) ?? "?"

    if (key.startsWith("(idle)")) { idle += microseconds; continue }

    if (key.startsWith("(root)")) continue
    busy += microseconds
    self.set(key, (self.get(key) ?? 0) + microseconds)
    const seen = new Set<string>()

    for (let current: number | undefined = id; current !== undefined; current = parents.get(current)) {
      const frameKey = keys.get(current) ?? "?"

      if (frameKey.startsWith("(root)") || seen.has(frameKey)) continue
      seen.add(frameKey)
      total.set(frameKey, (total.get(frameKey) ?? 0) + microseconds)
    }
  }

  const top = (map: Map<string, number>): FunctionTime[] => [...map].toSorted((a, b) => b[1] - a[1]).slice(0, limit).map(([name, microseconds]) => ({ name, ms: Math.round(microseconds / 100) / 10, percent: Math.round(1000 * microseconds / busy) / 10 }))

  return { busyMs: Math.round(busy / 1000), idleMs: Math.round(idle / 1000), topSelf: top(self), topTotal: top(total) }
}
