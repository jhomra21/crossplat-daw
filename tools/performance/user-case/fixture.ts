import path from "node:path"
import { root, type Fixture } from "../contract/spec"
import { userCaseArchiveName, userCaseProjectName, userCaseTracks } from "./spec"

// Kept apart from spec.ts: the generator runs in a browser, where node:path and the contract spec do not load.
export const userCaseFixture: Fixture = {
  archive: path.join(root, "tools/performance/fixtures", userCaseArchiveName),
  projectName: userCaseProjectName,
  tracks: userCaseTracks,
  // The editor mounts only the clips in view: at the harness window the two first copies of track 1 and the five others; the other four copies lie beyond the right edge.
  clips: 7,
  rewindPlayingDrags: true,
}
