// A stress project as a harness fixture: the archive generate.ts wrote, the counts the editor should show once it is open, and whether Play is expected to start.
import path from "node:path"
import { access } from "node:fs/promises"
import os from "node:os"
import type { Fixture } from "../contract/spec"
import { expectedPlayback } from "./limits"
import { planCounts, planProject } from "./plan"
import { findSpec } from "./spec"

// The editor has a selectable row for every track, group and return (ladder-006: 7 rows; the master row is not selectable). Clips are not counted: see countsMatch.
export const stressRun = async (specId: string, archiveDirectory: string): Promise<{ readonly fixture: Fixture; readonly playback: "plays" | "refused"; readonly dragLanes: { readonly from: number; readonly to: number } | undefined }> => {
  const spec = findSpec(specId)
  const plan = planProject(spec)
  const counts = planCounts(plan)
  const archive = path.join(archiveDirectory === "" ? path.join(os.tmpdir(), "daw-stress") : archiveDirectory, `${spec.id}.dawproject`)

  const audioLanes = plan.tracks.flatMap((track, index) => track.role === "track" && track.trackKind === "audio" && track.clips.length > 0 ? [index] : [])
  const [from, to] = audioLanes

  await access(archive).catch(() => { throw new Error(`${archive} is missing: run stress/generate.ts ${spec.id} first.`) })

  return {
    fixture: { archive, projectName: spec.title, tracks: counts.tracks + counts.groups + counts.returns },
    dragLanes: from === undefined || to === undefined ? undefined : { from, to },
    playback: expectedPlayback(plan).length > 0 ? "refused" : "plays",
  }
}
