// What a .heapsnapshot holds: size and count per constructor, detached DOM nodes, and what keeps the biggest growers alive.
import { z } from "zod"

const metaSchema = z.object({
  snapshot: z.object({
    meta: z.object({ node_fields: z.array(z.string()), node_types: z.tuple([z.array(z.string())], z.unknown()), edge_fields: z.array(z.string()), edge_types: z.tuple([z.array(z.string())], z.unknown()) }),
    node_count: z.number(),
    edge_count: z.number(),
  }),
  nodes: z.array(z.number()),
  edges: z.array(z.number()),
  strings: z.array(z.string()),
})

export type ClassStat = { count: number; bytes: number }

export type HeapSummary = {
  readonly totalBytes: number
  readonly nodeCount: number
  readonly detachedNodes: number
  readonly detachedBytes: number
  readonly classes: ReadonlyMap<string, ClassStat>
  readonly byType: Record<string, ClassStat>
  readonly arrayBufferBytes: number
  readonly retainers: ReadonlyMap<string, readonly string[]>
}

export const loadHeap = async (file: string) => metaSchema.parse(JSON.parse(await Bun.file(file).text()))

type Heap = Awaited<ReturnType<typeof loadHeap>>

const fieldIndex = (fields: readonly string[], name: string) => {
  const index = fields.indexOf(name)

  if (index < 0) throw new Error(`The heap snapshot has no ${name} field.`)

  return index
}

// Shortest retaining path from the GC roots to one node, over strong edges: [root ... node] as "name (type)" strings.
const retainerPaths = (heap: Heap, wanted: ReadonlyMap<string, number>) => {
  const nodeFields = heap.snapshot.meta.node_fields
  const edgeFields = heap.snapshot.meta.edge_fields
  const nodeStride = nodeFields.length
  const edgeStride = edgeFields.length
  const nameIndex = fieldIndex(nodeFields, "name")
  const typeIndex = fieldIndex(nodeFields, "type")
  const edgeCountIndex = fieldIndex(nodeFields, "edge_count")
  const edgeTypeIndex = fieldIndex(edgeFields, "type")
  const edgeNameIndex = fieldIndex(edgeFields, "name_or_index")
  const edgeTargetIndex = fieldIndex(edgeFields, "to_node")
  const edgeTypeNames = heap.snapshot.meta.edge_types[0]
  const nodeTypeNames = heap.snapshot.meta.node_types[0]

  const weak = new Set([edgeTypeNames.indexOf("weak"), edgeTypeNames.indexOf("shortcut")])
  const element = edgeTypeNames.indexOf("element")
  const hidden = edgeTypeNames.indexOf("hidden")
  const nodeCount = heap.snapshot.node_count
  const parent = new Int32Array(nodeCount).fill(-1)
  const parentEdgeName = new Int32Array(nodeCount).fill(-1)
  const parentEdgeType = new Int8Array(nodeCount).fill(-1)
  const firstEdge = new Uint32Array(nodeCount + 1)

  for (let node = 0; node < nodeCount; node += 1) firstEdge[node + 1] = (firstEdge[node] ?? 0) + (heap.nodes[node * nodeStride + edgeCountIndex] ?? 0)
  const queue = new Int32Array(nodeCount)
  let head = 0
  let tail = 0

  queue[tail++] = 0
  parent[0] = 0

  while (head < tail) {
    const node = queue[head++] ?? 0

    for (let edge = firstEdge[node] ?? 0; edge < (firstEdge[node + 1] ?? 0); edge += 1) {
      const type = heap.edges[edge * edgeStride + edgeTypeIndex] ?? 0
      const target = Math.floor((heap.edges[edge * edgeStride + edgeTargetIndex] ?? 0) / nodeStride)

      if (weak.has(type) || parent[target] !== -1) continue
      parent[target] = node
      parentEdgeType[target] = type
      parentEdgeName[target] = heap.edges[edge * edgeStride + edgeNameIndex] ?? 0
      queue[tail++] = target
    }
  }

  const describe = (node: number) => `${heap.strings[heap.nodes[node * nodeStride + nameIndex] ?? 0]?.slice(0, 60) ?? "?"} (${nodeTypeNames[heap.nodes[node * nodeStride + typeIndex] ?? 0] ?? "?"})`

  const paths = new Map<string, string[]>()

  for (const [className, node] of wanted) {
    const path: string[] = []

    for (let current = node, steps = 0; current > 0 && steps < 14; steps += 1) {
      const type = parentEdgeType[current] ?? -1
      const edgeName = type === element || type === hidden ? `[${parentEdgeName[current]}]` : heap.strings[parentEdgeName[current] ?? 0] ?? "?"

      path.push(`${describe(current)} <-${edgeName}-`)
      current = parent[current] ?? 0
    }

    paths.set(className, path.reverse())
  }

  return paths
}

export const summarizeHeap = (heap: Heap, retainersFor: readonly string[]): HeapSummary => {
  const nodeFields = heap.snapshot.meta.node_fields
  const stride = nodeFields.length
  const nameIndex = fieldIndex(nodeFields, "name")
  const typeIndex = fieldIndex(nodeFields, "type")
  const sizeIndex = fieldIndex(nodeFields, "self_size")
  const detachednessIndex = nodeFields.indexOf("detachedness")
  const nodeTypeNames = heap.snapshot.meta.node_types[0]

  const classes = new Map<string, ClassStat>()
  const byType: Record<string, ClassStat> = {}
  const sample = new Map<string, number>()
  let totalBytes = 0
  let detachedNodes = 0
  let detachedBytes = 0
  let arrayBufferBytes = 0

  for (let node = 0; node < heap.snapshot.node_count; node += 1) {
    const base = node * stride
    const type = nodeTypeNames[heap.nodes[base + typeIndex] ?? 0] ?? "?"
    const name = heap.strings[heap.nodes[base + nameIndex] ?? 0] ?? "?"
    const size = heap.nodes[base + sizeIndex] ?? 0
    const key = type === "object" || type === "native" ? name : `(${type})`
    const entry = classes.get(key) ?? { count: 0, bytes: 0 }
    const typeEntry = byType[type] ?? { count: 0, bytes: 0 }

    entry.count += 1
    entry.bytes += size
    typeEntry.count += 1
    typeEntry.bytes += size
    classes.set(key, entry)
    byType[type] = typeEntry
    totalBytes += size

    if (name.startsWith("Detached ") || (detachednessIndex >= 0 && heap.nodes[base + detachednessIndex] === 2)) { detachedNodes += 1; detachedBytes += size }

    if (name === "system / JSArrayBufferData" || name === "ArrayBuffer") arrayBufferBytes += size

    if (retainersFor.includes(key) && !sample.has(key)) sample.set(key, node)
  }

  return { totalBytes, nodeCount: heap.snapshot.node_count, detachedNodes, detachedBytes, classes, byType, arrayBufferBytes, retainers: retainersFor.length > 0 ? retainerPaths(heap, sample) : new Map() }
}

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024 * 100) / 100

export const compareClasses = (before: HeapSummary, after: HeapSummary, limit = 15) => [...after.classes]
  .map(([name, stat]) => ({ name, count: stat.count, countDelta: stat.count - (before.classes.get(name)?.count ?? 0), mb: mb(stat.bytes), mbDelta: mb(stat.bytes - (before.classes.get(name)?.bytes ?? 0)) }))
  .toSorted((a, b) => b.mbDelta - a.mbDelta)
  .slice(0, limit)

export const brief = (summary: HeapSummary) => ({
  totalMb: mb(summary.totalBytes),
  nodes: summary.nodeCount,
  detachedNodes: summary.detachedNodes,
  detachedMb: mb(summary.detachedBytes),
  arrayBufferMb: mb(summary.arrayBufferBytes),
  byTypeMb: Object.fromEntries(Object.entries(summary.byType).toSorted((a, b) => b[1].bytes - a[1].bytes).slice(0, 8).map(([type, stat]) => [type, mb(stat.bytes)])),
  topClassesMb: [...summary.classes].toSorted((a, b) => b[1].bytes - a[1].bytes).slice(0, 12).map(([name, stat]) => ({ name, count: stat.count, mb: mb(stat.bytes) })),
})
