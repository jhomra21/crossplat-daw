import { createMemo, type Accessor } from "solid-js"
import { replaceEqualDeep } from "@tanstack/solid-query"
import type { Track } from "@daw-browser/timeline-core/types"
import { localProjectChangeSequence, otherTabProjectChangeSequence } from "~/lib/local-project-changes"

// One object for as long as nothing a playback compile reads has changed. Saving an edit reloads the project as new
// objects that hold the same values, so the values are compared. Whether a freeze file can still be read is not among
// them: with a frozen track, every change of the stored project counts. What another tab saves reaches the stored rows a
// compile reads, but not the values here, so each of those counts too.
export const createPlaybackCompileInputs = (input: {
  projectId: Accessor<string>
  tracks: Accessor<Track[]>
  read: () => object
}): (() => object) => {
  // Compared on every change, not when a compile asks: a value that changed and changed back while a compile read it must
  // count, or what that compile read would pass for the project before the change.
  const current = createMemo(() => ({ projectId: input.projectId(), tracks: input.tracks(), values: input.read() }), {
    equals: (previous, next) => replaceEqualDeep(previous, next) === previous,
  })

  let latest: { current: object; stored: number; otherTabs: number } | undefined

  return () => {
    const next = {
      current: current(),
      stored: input.tracks().some((track) => track.freeze) ? localProjectChangeSequence(input.projectId()) : 0,
      otherTabs: otherTabProjectChangeSequence(input.projectId()),
    }

    if (latest?.current !== next.current || latest.stored !== next.stored || latest.otherTabs !== next.otherTabs) latest = next

    return latest
  }
}
