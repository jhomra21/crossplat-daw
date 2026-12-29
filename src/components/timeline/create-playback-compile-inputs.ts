import { createMemo, type Accessor } from "solid-js"
import { localProjectChangeSequence } from "~/lib/local-project-changes"

// One object for as long as nothing a playback compile reads has changed: neither `read`, nor the project's stored rows
// and files, which the compile reads from the local database and which announce every change.
export const createPlaybackCompileInputs = (input: { projectId: Accessor<string>; read: () => object }): (() => object) => {
  const current = createMemo(() => ({ projectId: input.projectId(), values: input.read() }))
  let latest: { current: object; stored: number } | undefined

  return () => {
    const next = { current: current(), stored: localProjectChangeSequence(input.projectId()) }

    if (latest?.current !== next.current || latest.stored !== next.stored) latest = next

    return latest
  }
}
