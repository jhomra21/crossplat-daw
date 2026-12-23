import { isClipCompatibleWithTrack } from '@daw-browser/timeline-core/track-routing'
import type { Track } from '@daw-browser/timeline-core/types'
import type { SectionAutomationFragment, SectionClipFragment } from '~/lib/timeline-section-edit'

export type TimelineSectionClipboard = {
  // A time selection is one block of time, silence included: pasting it replaces its whole span on every track.
  // A clipboard built from whole clips replaces only the spans its clips cover.
  isTimeSelection: boolean
  durationSec: number
  trackIds: Track['id'][]
  clips: SectionClipFragment[]
  automation: SectionAutomationFragment[]
}

// Where a paste lands: the clipboard's tracks keep their order and spacing from the destination track down. A paste that does
// not fit is refused whole, so material never lands on a track of the wrong kind, on one that is not there, or on a locked one.
export const placeSectionClipboard = (input: {
  clipboard: TimelineSectionClipboard
  tracks: readonly Pick<Track, 'id' | 'kind' | 'channelRole'>[]
  displayTrackIds: readonly Track['id'][]
  destinationTrackId: Track['id']
  canWriteTrack: (trackId: Track['id']) => boolean
}): { clipboard: TimelineSectionClipboard } | { refusal: string } => {
  const { clipboard, displayTrackIds } = input
  const indexByTrackId = new Map(displayTrackIds.map((trackId, index) => [trackId, index]))
  const tracksById = new Map(input.tracks.map((track) => [track.id, track]))
  const destinationIndex = indexByTrackId.get(input.destinationTrackId)

  const sources = clipboard.trackIds.flatMap((trackId) => {
    const index = indexByTrackId.get(trackId)

    return index === undefined ? [] : [{ trackId, index }]
  })

  if (destinationIndex === undefined || sources.length === 0 || sources.length !== clipboard.trackIds.length) {
    return { refusal: 'The tracks the clipboard came from are no longer shown.' }
  }

  const firstSourceIndex = Math.min(...sources.map((source) => source.index))
  const targetByTrackId = new Map<Track['id'], Track['id']>()

  for (const { trackId, index } of sources) {
    const targetTrackId = displayTrackIds[destinationIndex + index - firstSourceIndex]

    if (targetTrackId === undefined) return { refusal: 'There are not enough tracks below the insert marker for this paste.' }

    if (!input.canWriteTrack(targetTrackId)) return { refusal: 'This track is locked by someone else.' }
    targetByTrackId.set(trackId, targetTrackId)
  }

  const clips = clipboard.clips.map((fragment) => ({ ...fragment, targetTrackId: targetByTrackId.get(fragment.sourceTrackId) ?? fragment.targetTrackId }))

  for (const fragment of clips) {
    if (!isClipCompatibleWithTrack(tracksById.get(fragment.targetTrackId), fragment.clip)) {
      return { refusal: fragment.clip.midi ? 'MIDI clips can only be pasted onto instrument tracks.' : 'Audio clips can only be pasted onto audio tracks.' }
    }
  }

  return {
    clipboard: {
      ...clipboard,
      trackIds: clipboard.trackIds.map((trackId) => targetByTrackId.get(trackId) ?? trackId),
      clips,
      automation: clipboard.automation.map((fragment) => ({ ...fragment, targetTrackId: targetByTrackId.get(fragment.targetTrackId) ?? fragment.targetTrackId })),
    },
  }
}

export function createTimelineSectionClipboard() {
  let value: TimelineSectionClipboard | null = null

  return {
    read: () => value,
    write: (next: TimelineSectionClipboard) => {
      value = next
    },
    clear: () => {
      value = null
    },
  }
}
