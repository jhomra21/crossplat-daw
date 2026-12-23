#!/usr/bin/env bun
// Usage: bun tools/performance/stress/generate.ts <spec-id> [--trim-db -6] [--out <dir>]
// Writes <out>/<spec-id>.dawproject (default: <os tmp>/daw-stress) and its sha256. Nothing under the repo, nothing committed.
import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import { mkdir, rename, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { browserCommand, buildBrowserRuntime, waitForBrowserValue, withBrowserServer } from "../browser-harness"
import { assertDiskRoom, estimateBudget } from "./budget"
import { planProject } from "./plan"
import { findSpec } from "./spec"

const args = process.argv.slice(2)

const flag = (name: string) => {
  const at = args.indexOf(name)

  return at === -1 ? undefined : args[at + 1]
}

const spec = findSpec(args[0] ?? "")
const trimDb = Number(flag("--trim-db") ?? "0")
const directory = flag("--out") ?? path.join(os.tmpdir(), "daw-stress")

await mkdir(directory, { recursive: true })

await assertDiskRoom(directory, estimateBudget(planProject(spec, { trimDb })))

const runtime = await buildBrowserRuntime({ entrypoint: path.join(import.meta.dir, "generator-runtime.ts"), name: `stress-${spec.id}` })
const archivePath = path.join(directory, `${spec.id}.dawproject`)
const temporary = `${archivePath}.${crypto.randomUUID()}.tmp`
const hash = createHash("sha256")
let received = 0

try {
  const result = await withBrowserServer(runtime, async (server) => {
    const session = `daw-stress-${crypto.randomUUID()}`
    const uploadUrl = new URL("/fixture-stream", server.url)
    uploadUrl.searchParams.set("token", server.uploadToken)
    server.uploadStream = async (body) => {
      try {
        await pipeline(Readable.from(body), new Transform({ transform(chunk: Buffer, _encoding, callback) { received += chunk.length; hash.update(chunk); callback(null, chunk) } }), createWriteStream(temporary, { flags: "wx" }))

        return new Response("ok")
      } catch (error) {
        return new Response(error instanceof Error ? error.message : String(error), { status: 500 })
      }
    }

    try {
      await browserCommand(session, ["open", `${server.url}?spec=${spec.id}&trimDb=${trimDb}&upload=${encodeURIComponent(uploadUrl.toString())}`])

      return await waitForBrowserValue(session, "window.__stressResult", 1_800_000)
    } catch (error) {
      const stage = await browserCommand(session, ["eval", "window.__stressStage ?? 'stage unavailable'"]).catch(() => "stage unavailable")
      throw new Error(`${error instanceof Error ? error.message : String(error)}; stage: ${stage}`)
    } finally {
      await browserCommand(session, ["close"]).catch(() => undefined)
    }
  })

  // The page reports its own failure as the result; without this the rename of a file never uploaded hides it.
  if (received === 0) throw new Error(`The generator page uploaded nothing: ${result}`)
  await rename(temporary, archivePath)
  const digest = hash.digest("hex")
  await writeFile(`${archivePath}.sha256`, `${digest}  ${path.basename(archivePath)}\n`)
  console.log(JSON.stringify({ archive: archivePath, sha256: digest, received, result }, null, 2))
} catch (error) {
  await unlink(temporary).catch(() => undefined)
  throw error
}
