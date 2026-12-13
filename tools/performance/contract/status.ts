import path from "node:path"
import { readSummaries, summaryDirectories } from "./summary-files"

// An empty exit code means that target never finished.
const exitCode = (value: string) => value === "" ? null : Number(value)

export const recordingStatus = async (input: { out: string; startedAt: string; webExit: string; macExit: string }) => {
  const directories = await summaryDirectories(input.out)
  const found = (await Promise.all(directories.map(async (directory) => (await readSummaries(directory)).map((summary) => ({ directory, summary }))))).flat()

  return {
    startedAt: input.startedAt,
    endedAt: new Date().toISOString(),
    exitCodes: { web: exitCode(input.webExit), mac: exitCode(input.macExit) },
    sets: found.flatMap(({ directory, summary }) => summary.sets.map((set) => ({ directory: path.resolve(directory), target: set.target, fixture: set.fixture, valid: set.valid }))),
  }
}
