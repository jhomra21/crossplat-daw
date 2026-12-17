// What a project still owes before the timeline may be played or edited.
// The clips are counted the way the playback session decides its paused preview has to wait for them.

export type LoadStateClip = {
  midi?: unknown
  sourceAssetKey?: string
  buffer?: unknown
  mediaReady?: boolean
  mediaStatus?: "missing" | "permission-denied"
}

export type LoadStateTrack = { clips: readonly LoadStateClip[] }

// A clip with audio that has neither decoded media nor a final failure to show for it. Missing and permission-denied media
// are answers, not pending work, so they never hold a project closed.
export const isAudioClipHydrationPending = (clip: LoadStateClip) => (
  !clip.midi
  && Boolean(clip.sourceAssetKey)
  && !clip.buffer
  && !clip.mediaReady
  && clip.mediaStatus !== "missing"
  && clip.mediaStatus !== "permission-denied"
)

// The project and generation a load fact belongs to. Facts carry it instead of being reset, so a switch can never read the last project's.
export const projectLoadScope = (projectId: string | undefined, generation: number) => `${projectId}\u0000${generation}`

type ProjectLoadPhase = "opening" | "loading-audio" | "preparing-engine" | "ready"

type ProjectLoadInput = {
  // The timeline of this project and generation has been applied.
  timelineLoaded: boolean
  // Only projects whose audio is loaded on open: a cloud project's clips are not, so they are not counted.
  tracks: readonly LoadStateTrack[]
  // "mac" waits for the desktop engine to prepare its paused preview; the browser has nothing to prepare before Play.
  target: "web" | "mac"
  previewSettled: boolean
  lifecycleReady: boolean
  // Project id and generation. A scope that has opened stays open, so a clip added later does not close it again; a switch starts over.
  scope: string
  openedScope: string | undefined
}

export type ProjectLoadState = { ready: boolean; phase: ProjectLoadPhase; done: number; total: number }

export const readProjectLoadState = (input: ProjectLoadInput): ProjectLoadState => {
  let total = 0
  let pending = 0

  for (const track of input.tracks) {
    for (const clip of track.clips) {
      if (clip.midi || !clip.sourceAssetKey) continue
      total += 1

      if (isAudioClipHydrationPending(clip)) pending += 1
    }
  }

  const done = total - pending
  // A native host that failed or is recovering will not prepare a preview, so it must not hold the project closed.
  const engineSettled = input.target === "web" || input.previewSettled || !input.lifecycleReady

  const phase: ProjectLoadPhase = !input.timelineLoaded ? "opening"
    : pending > 0 ? "loading-audio"
      : !engineSettled ? "preparing-engine"
        : "ready"

  return input.openedScope === input.scope || phase === "ready"
    ? { ready: true, phase: "ready", done, total }
    : { ready: false, phase, done, total }
}
