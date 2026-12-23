// A stress project as a harness fixture: the archive generate.ts wrote, the counts the editor should show once it is open, and whether Play is expected to start.
import path from "node:path"
import { access } from "node:fs/promises"
import os from "node:os"
import type { Fixture } from "../contract/spec"
import { expectedPlayback } from "./limits"
import { planCounts, planProject } from "./plan"
import { findSpec } from "./spec"

// The editor lists every track, group and return plus the master row (the 30-track fixture: 30 tracks, 31 rows).
export const stressRun = async (specId: string, archiveDirectory: string): Promise<{ readonly fixture: Fixture; readonly playback: "plays" | "refused" }> => {
  const spec = findSpec(specId)
  const plan = planProject(spec)
  const counts = planCounts(plan)
  const archive = path.join(archiveDirectory === "" ? path.join(os.tmpdir(), "daw-stress") : archiveDirectory, `${spec.id}.dawproject`)

  await access(archive).catch(() => { throw new Error(`${archive} is missing: run stress/generate.ts ${spec.id} first.`) })

  return {
    fixture: { archive, projectName: spec.title, tracks: counts.tracks + counts.groups + counts.returns + 1, clips: counts.audioClips + counts.midiClips },
    playback: expectedPlayback(plan).length > 0 ? "refused" : "plays",
  }
}
