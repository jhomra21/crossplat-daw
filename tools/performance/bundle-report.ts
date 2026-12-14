import { gzipSync } from "node:zlib"
import { readFile, readdir } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"

const sizeSchema = z.object({ file: z.string(), bytes: z.number(), gzipBytes: z.number() })

export const bundleReportSchema = z.object({
  entry: sizeSchema,
  entryGraph: z.object({ files: z.array(sizeSchema), bytes: z.number(), gzipBytes: z.number() }),
  total: z.object({ files: z.number(), bytes: z.number(), gzipBytes: z.number() }),
})

export type BundleReport = z.infer<typeof bundleReportSchema>

const scriptSource = /<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/
const preloadSource = /<link\b[^>]*\brel="modulepreload"[^>]*\bhref="([^"]+)"/g

// The files the browser fetches before the editor can run: the module script plus its modulepreload links.
export const entryFiles = (indexHtml: string) => {
  const script = scriptSource.exec(indexHtml)?.[1]

  if (!script) throw new Error("index.html has no module script.")

  return { script, preloads: [...indexHtml.matchAll(preloadSource)].map((match) => match[1] ?? "") }
}

const measure = (file: string, source: Uint8Array) => ({ file, bytes: source.byteLength, gzipBytes: gzipSync(source).byteLength })

const listJavaScript = async (directory: string): Promise<string[]> => {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true })

  return entries.filter((entry) => entry.isFile() && entry.name.endsWith(".js")).map((entry) => path.join(entry.parentPath, entry.name))
}

export const buildBundleReport = async (clientDirectory: string): Promise<BundleReport> => {
  const { script, preloads } = entryFiles(await readFile(path.join(clientDirectory, "index.html"), "utf8"))
  const read = async (url: string) => measure(url, await readFile(path.join(clientDirectory, url)))
  const graph = await Promise.all([script, ...preloads].map(read))
  const [entry] = graph

  if (!entry) throw new Error("The entry graph is empty.")

  // The service worker and workbox runtime are not app code; the workers and worklets under public/ ship but do not load at first paint.
  const files = (await listJavaScript(path.join(clientDirectory, "assets"))).map((absolute) => path.relative(clientDirectory, absolute))
  const sizes = await Promise.all(files.map((file) => read(file)))

  return {
    entry,
    entryGraph: { files: graph, bytes: graph.reduce((sum, item) => sum + item.bytes, 0), gzipBytes: graph.reduce((sum, item) => sum + item.gzipBytes, 0) },
    total: { files: sizes.length, bytes: sizes.reduce((sum, item) => sum + item.bytes, 0), gzipBytes: sizes.reduce((sum, item) => sum + item.gzipBytes, 0) },
  }
}

export const budgetSchema = z.object({ maxEntryGraphGzipBytes: z.number().int().positive(), maxFirstOpenJsGzipBytes: z.number().int().positive() })

export const budgetFailure = (report: BundleReport, budget: z.infer<typeof budgetSchema>) =>
  report.entryGraph.gzipBytes > budget.maxEntryGraphGzipBytes
    ? `Entry graph is ${report.entryGraph.gzipBytes} bytes gzip, over the ${budget.maxEntryGraphGzipBytes} budget.`
    : undefined
