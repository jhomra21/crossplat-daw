#!/usr/bin/env bun
// Writes the 6-track user-case fixture (tools/performance/fixtures/user-case-6-track-v1.dawproject) and its SHA-256.
import { mkdir, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import path from "node:path"
import { z } from "zod"
import { browserCommand, buildBrowserRuntime, waitForBrowserValue, withBrowserServer } from "../browser-harness"
import { userCaseFixture } from "./fixture"
import { userCaseArchiveName } from "./spec"

const resultSchema = z.union([z.object({ tracks: z.number(), clips: z.number() }), z.object({ error: z.string() })])

await mkdir(path.dirname(userCaseFixture.archive), { recursive: true })

const runtimePath = await buildBrowserRuntime({ entrypoint: path.join(import.meta.dir, "generator-runtime.ts"), name: "user-case-generator" })

let archive: Uint8Array<ArrayBufferLike> = new Uint8Array()

const result = await withBrowserServer(runtimePath, async (server) => {
  const session = `daw-user-case-fixture-${crypto.randomUUID()}`
  const uploadUrl = new URL("/fixture", server.url)

  uploadUrl.searchParams.set("token", server.uploadToken)
  server.upload = async (body) => {
    archive = body

    return new Response("ok")
  }

  try {
    await browserCommand(session, ["open", `${server.url}?upload=${encodeURIComponent(uploadUrl.toString())}`])
    const output = await waitForBrowserValue(session, "window.__userCaseResult", 120_000)

    return resultSchema.parse(JSON.parse(z.string().parse(JSON.parse(output))))
  } catch (error) {
    const diagnostics = await Promise.all([browserCommand(session, ["console"]).catch(() => "console unavailable"), browserCommand(session, ["errors"]).catch(() => "errors unavailable")])

    throw new Error(`${error instanceof Error ? error.message : String(error)}; ${diagnostics.join(" | ")}`)
  } finally {
    await browserCommand(session, ["close"]).catch(() => undefined)
  }
})


// The page can run the generator twice (a reload); the second upload is refused with 409 after the first was accepted, which leaves an error result next to a good archive.
if (archive.byteLength === 0) throw new Error("error" in result ? result.error : "Fixture generator returned an empty archive.")

await writeFile(userCaseFixture.archive, archive)

const hash = createHash("sha256").update(archive).digest("hex")

await writeFile(`${userCaseFixture.archive}.sha256`, `${hash}  ${userCaseArchiveName}\n`)

console.log(JSON.stringify({ archive: userCaseFixture.archive, bytes: archive.byteLength, sha256: hash }))
