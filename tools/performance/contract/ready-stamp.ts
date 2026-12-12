// Reads the native `session-committed` stamps from the main-process log and waits for the one the harness needs.

// Wall-clock epochs of every native session commit in the log, in log order.
export const sessionCommitStamps = (log: string) => [...log.matchAll(/\[benchmark-startup\] session-committed epochMs=(\d+)/g)].map((match) => Number(match[1]))

// The first commit at or after the open mark: the graph is published to the audio host and the paused preview is prepared.
export const readyStamp = (stamps: readonly number[], openStartEpochMs: number) => stamps.find((stamp) => stamp >= openStartEpochMs)

// The dashboard's own commit lands after its landing-ready mark, so a commit after that mark is the dashboard's.
export const dashboardCommitStamp = (stamps: readonly number[], landingReadyEpochMs: number) => stamps.find((stamp) => stamp > landingReadyEpochMs)

// Polls because the native log is process output with no event to wait on.
export const waitForStamp = async (find: () => number | undefined, input: { timeoutMs: number; message: string }) => {
  const startedAt = performance.now()

  for (;;) {
    const stamp = find()

    if (stamp !== undefined) return stamp

    if (performance.now() - startedAt > input.timeoutMs) throw new Error(input.message)
    await Bun.sleep(20)
  }
}
