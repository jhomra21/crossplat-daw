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
