#!/usr/bin/env bun
// Called by record.sh: bun record-status.ts <out> <startedAt> <webExit> <macExit>.
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { recordingStatus } from "./status"

const [out = "", startedAt = "", webExit = "", macExit = ""] = Bun.argv.slice(2)

await writeFile(path.join(out, "status.json"), JSON.stringify(await recordingStatus({ out, startedAt, webExit, macExit }), null, 2))
