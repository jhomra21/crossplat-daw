#!/usr/bin/env bun
// Called by record.sh: bun record-status.ts <out> <startedAt> <webExit> <macExit>. An empty exit code means that target never finished.
import { readdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { summaryFile } from "./spec"

const [out = "", startedAt = "", webExit = "", macExit = ""] = Bun.argv.slice(2)

const exitCode = (value: string) => value === "" ? null : Number(value)

const summariesIn = async (directory: string) => {
  const names = (await readdir(directory).catch(() => [])).filter((name) => /^summary-.*\.json$/.test(name))

  return Promise.all(names.map(async (name) => ({ directory, summary: summaryFile.parse(JSON.parse(await readFile(path.join(directory, name), "utf8"))) })))
}

const subdirectories = (await readdir(out, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => path.join(out, entry.name))
const found = (await Promise.all([out, ...subdirectories].map(summariesIn))).flat()

const status = {
  startedAt,
  endedAt: new Date().toISOString(),
  exitCodes: { web: exitCode(webExit), mac: exitCode(macExit) },
  sets: found.flatMap(({ directory, summary }) => summary.sets.map((set) => ({ directory, target: set.target, fixture: set.fixture, valid: set.valid }))),
}

await writeFile(path.join(out, "status.json"), JSON.stringify(status, null, 2))
