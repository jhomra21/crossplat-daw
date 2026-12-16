// The composited layers of a page with the reasons and owner element of each, read through the CDP LayerTree domain.
import { z } from "zod"
import type { Cdp } from "./cdp"

const layerSchema = z.object({ layerId: z.string(), width: z.number(), height: z.number(), drawsContent: z.boolean(), backendNodeId: z.number().optional(), parentLayerId: z.string().optional(), invisible: z.boolean().optional() })

// The first layer tree the page reports after LayerTree.enable.
export const layerTree = async (page: Cdp) => {
  const layers = new Promise<z.infer<typeof layerSchema>[]>((resolve) => {
    page.on("LayerTree.layerTreeDidChange", (params) => { if (params.layers) resolve(z.array(layerSchema).parse(params.layers)) })
  })

  await page.send("DOM.enable")
  await page.send("LayerTree.enable")
  const tree = await Promise.race([layers, Bun.sleep(10_000).then(() => [])])

  const described = await Promise.all(tree.map(async (layer) => {
    const reasons = z.object({ compositingReasonIds: z.array(z.string()).optional(), compositingReasons: z.array(z.string()).optional() }).parse(await page.send("LayerTree.compositingReasons", { layerId: layer.layerId }).catch(() => ({})))
    const node = layer.backendNodeId === undefined ? undefined : await page.send("DOM.describeNode", { backendNodeId: layer.backendNodeId }).catch(() => undefined)
    const attributes: string[] = node?.node?.attributes ?? []
    const attribute = (name: string) => (attributes.includes(name) ? attributes[attributes.indexOf(name) + 1] : "") ?? ""

    return { ...layer, reasons: reasons.compositingReasonIds ?? reasons.compositingReasons ?? [], element: node ? `${String(node.node.nodeName).toLowerCase()}|${(attribute("aria-label") || attribute("title") || attribute("data-testid") || attribute("class")).slice(0, 60)}` : null }
  }))

  await page.send("LayerTree.disable")

  return described
}
