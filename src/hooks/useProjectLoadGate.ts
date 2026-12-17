import { createEffect, createMemo, createSignal, type Accessor } from "solid-js"
import { isLocalId } from "@daw-browser/shared"
import { projectLoadScope, readProjectLoadState, type LoadStateTrack } from "~/lib/project-load-state"

type Input = {
  projectId: Accessor<string>
  generation: Accessor<number>
  loadedTimelineScope: Accessor<string | undefined>
  settledPreviewScope: Accessor<string | undefined>
  lifecycleReady: Accessor<boolean>
  tracks: Accessor<readonly LoadStateTrack[]>
  nativeAudio: boolean
  // Runs once when the project becomes ready or is opened anyway.
  onOpened: () => void
}

// Whether the timeline of the open project may be played and edited. Once a project and generation has opened, it stays
// open: a clip added later is the playback session's business (it rebuilds), not a reason to close the project again.
export const useProjectLoadGate = (input: Input) => {
  const [openedScope, setOpenedScope] = createSignal<string>()
  const scope = () => projectLoadScope(input.projectId(), input.generation())

  const state = createMemo(() => {
    const current = scope()
    // A cloud project's clips are not loaded on open and its playback streams them, so only the timeline itself is awaited.
    const preloadsAudio = isLocalId("project", input.projectId())

    return readProjectLoadState({
      timelineLoaded: input.loadedTimelineScope() === current,
      tracks: preloadsAudio ? input.tracks() : [],
      target: input.nativeAudio && preloadsAudio ? "mac" : "web",
      previewSettled: input.settledPreviewScope() === current,
      lifecycleReady: input.lifecycleReady(),
      scope: current,
      dismissedScope: openedScope(),
    })
  })

  createEffect(
    () => state().ready ? scope() : undefined,
    (readyScope) => {
      if (readyScope === undefined || readyScope === openedScope()) return
      setOpenedScope(readyScope)
      input.onOpened()
    },
  )

  return {
    state,
    isLoading: () => input.projectId() !== "" && !state().ready,
    openAnyway: () => setOpenedScope(scope()),
  }
}
