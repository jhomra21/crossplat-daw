import { createEffect, createMemo, createSignal, type Accessor } from 'solid-js'
import { isLocalId } from '@daw-browser/shared'
import { projectMidiProjectTracks, subscribeMidiProjectProjection } from '~/lib/midi/editor-persistence'
import type { RuntimeTrack } from '~/lib/timeline-runtime-types'

// What playback reads: the timeline's tracks with the note edits of a local project that are still being saved. An edit
// is heard without waiting for its save, and one that could not be saved leaves the sound together with the editor.
export const createPlaybackTracks = (projectId: Accessor<string>, tracks: Accessor<RuntimeTrack[]>): Accessor<RuntimeTrack[]> => {
  const [edits, setEdits] = createSignal(0)

  createEffect(projectId, (id) => subscribeMidiProjectProjection(id, () => { setEdits((count) => count + 1) }))

  return createMemo(() => {
    edits()

    return isLocalId('project', projectId()) ? projectMidiProjectTracks(projectId(), tracks()) : tracks()
  })
}
