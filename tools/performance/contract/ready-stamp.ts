// Reads the native `session-committed` stamps from the main-process log and waits for the one the harness needs.

import { StepTimeout } from "./timeout"

export type CommitStamp = { epochMs: number; tracks: number | undefined }

// Every native session commit in the log, in log order, with the tracks of the graph it committed (absent in logs from an older app build).
export const sessionCommitStamps = (log: string): CommitStamp[] => [...log.matchAll(/\[benchmark-startup\] session-committed epochMs=(\d+)(?: tracks=(\d+))?/g)]
  .map((match) => ({ epochMs: Number(match[1]), tracks: match[2] === undefined ? undefined : Number(match[2]) }))

export const commitsAfterOpen = (stamps: readonly CommitStamp[], openStartEpochMs: number) => stamps.filter((stamp) => stamp.epochMs >= openStartEpochMs)

// The first commit at or after the open mark that holds every track of the opened project. An earlier commit with fewer tracks is a
// partial publication, not ready to play.
export const readyStamp = (stamps: readonly CommitStamp[], openStartEpochMs: number, expectedTracks: number) => {
  const opened = commitsAfterOpen(stamps, openStartEpochMs)

  if (opened.some((stamp) => stamp.tracks === undefined)) throw new Error("The main-process log has session-committed stamps without a track count: rebuild the packaged app.")

  return opened.find((stamp) => stamp.tracks === expectedTracks)?.epochMs
}

// The dashboard's own commit lands after its landing-ready mark, so a commit after that mark is the dashboard's.
export const dashboardCommitStamp = (stamps: readonly CommitStamp[], landingReadyEpochMs: number) => stamps.find((stamp) => stamp.epochMs > landingReadyEpochMs)?.epochMs

// Polls because the native log is process output with no event to wait on.
export const waitForStamp = async (find: () => number | undefined, input: { timeoutMs: number; message: string }) => {
  const startedAt = performance.now()

  for (;;) {
    const stamp = find()

    if (stamp !== undefined) return stamp

    if (performance.now() - startedAt > input.timeoutMs) throw new StepTimeout(input.message)
    await Bun.sleep(20)
  }
}
