import { createEffect, createSignal, type Accessor } from 'solid-js'

import type { Clip, Track } from '@daw-browser/timeline-core/types'
import type { RuntimeTrack } from '~/lib/timeline-runtime-types'
import type { TimelineRangeSelection } from '~/lib/timeline-range-selection'
import {
  createRangeDragPreviews,
  isPointInRangeSelection,
  rangeDragDestinationSec,
  shiftRangeDragPreviews,
} from '~/lib/timeline-range-drag'
import { trackIndexAtY } from '~/lib/timeline-track-layout'
import { isCopyDragModifier } from '~/lib/runtime'
import { useDrag } from './useDrag'
import {
  timelineLanePressOf,
  timelinePointerCoordinates,
  timelineTimeAtViewportX,
  type TimelineLanePointerSurface,
  type TimelineLanePress,
} from './useTimelineSelection'

type RangeDragOptions = {
  range: Accessor<TimelineRangeSelection | null>
  tracks: Accessor<RuntimeTrack[]>
  grid: Accessor<{ enabled: boolean; bpm: number; denominator: number }>
  pixelsPerSecond: Accessor<number>
  visibleStartSec: Accessor<number>
  projectId: Accessor<string | undefined>
  userId: Accessor<string | undefined>
  setPreviewClips: (previews: Map<Track['id'], Clip[]>) => void
  // Resolves once the move has settled, whether or not it went through; it tells the user why a move was refused.
  move: (range: TimelineRangeSelection, toStartSec: number) => Promise<void>
  // Ctrl, held at the press and at the drop, copies the range to the drop position instead of moving it.
  copy: (range: TimelineRangeSelection, toStartSec: number) => Promise<void>
  // What the press would have done had it not landed inside the range: it runs when the pointer is released without a drag.
  click: (press: TimelineLanePress, surface: TimelineLanePointerSurface) => boolean
}

// Movement under this many pixels is a click, the same threshold the marquee uses.
const DRAG_THRESHOLD_PX = 4

type Gesture = {
  range: TimelineRangeSelection
  press: TimelineLanePress
  surface: TimelineLanePointerSurface
  copy: boolean
  // Built when the pointer first leaves the threshold, once per gesture.
  ghosts: Map<Track['id'], Clip[]> | undefined
  destinationSec: number
}

// Dragging inside a time selection moves what it covers. A press it does not claim, and a release under the threshold, are the lane's own.
export function useTimelineRangeDrag(options: RangeDragOptions) {
  const [destination, setDestination] = createSignal<TimelineRangeSelection | null>(null)
  let gesture: Gesture | undefined
  let moving = false

  const destinationFor = (current: Gesture, clientX: number) => rangeDragDestinationSec({
    range: current.range,
    deltaSec: (clientX - current.press.clientX) / Math.max(1e-9, options.pixelsPerSecond()),
    grid: options.grid(),
  })

  const clearPreview = () => {
    setDestination(null)
    options.setPreviewClips(new Map())
  }

  const showAt = (current: Gesture, destinationSec: number) => {
    current.ghosts ??= createRangeDragPreviews({
      tracks: options.tracks(),
      range: current.range,
      destinationStartSec: current.range.startSec,
      bpm: options.grid().bpm,
    })

    current.destinationSec = destinationSec
    setDestination({ ...current.range, startSec: destinationSec, endSec: destinationSec + current.range.endSec - current.range.startSec })
    options.setPreviewClips(shiftRangeDragPreviews(current.ghosts, destinationSec - current.range.startSec))
  }

  const settle = async (current: Gesture, destinationSec: number) => {
    moving = true

    try {
      await (current.copy ? options.copy : options.move)(current.range, destinationSec)
    } finally {
      moving = false
      clearPreview()
    }
  }

  const drag = useDrag({
    onDragMove: (pos, event) => {
      const current = gesture

      if (!current) return

      // Letting go of the copy key once the copy shows cancels it, as it does for a whole clip.
      if (current.copy && !isCopyDragModifier(event) && current.ghosts !== undefined) {
        drag.abortDrag()

        return
      }

      if (current.ghosts === undefined && Math.max(Math.abs(pos.x - current.press.clientX), Math.abs(pos.y - current.press.clientY)) <= DRAG_THRESHOLD_PX) return
      const destinationSec = destinationFor(current, pos.x)

      if (current.ghosts !== undefined && destinationSec === current.destinationSec) return
      showAt(current, destinationSec)
    },
    onDragEnd: (pos, event) => {
      const current = gesture
      gesture = undefined

      if (!current) return

      if (current.ghosts === undefined) {
        options.click(current.press, current.surface)

        return
      }

      const destinationSec = destinationFor(current, pos.x)

      // A move dropped where it began still cuts the range out of its clips, so the pieces stay separate; a copy there adds nothing.
      if (current.copy && (!isCopyDragModifier(event) || destinationSec === current.range.startSec)) {
        clearPreview()

        return
      }

      showAt(current, destinationSec)

      return settle(current, destinationSec)
    },
    onDragCancel: () => {
      gesture = undefined
      clearPreview()
    },
  })

  // A project or user change leaves the range, and the gesture, meaningless.
  createEffect(options.projectId, () => drag.abortDrag())
  createEffect(options.userId, () => drag.abortDrag())

  // Resolves true when it claimed the press, which is then no longer the lane's.
  const onLanePointerDown = (event: PointerEvent, surface: TimelineLanePointerSurface) => {
    const range = options.range()
    const element = surface.element

    if (!range || !element || event.button !== 0 || event.shiftKey || event.pointerType === 'touch') return false
    const { x, y } = timelinePointerCoordinates(event, element, 0, false)
    const row = surface.rows[trackIndexAtY(surface.rows, y - surface.rulerOffsetPx)]
    const timeSec = timelineTimeAtViewportX(x, options.pixelsPerSecond(), options.visibleStartSec())

    if (!isPointInRangeSelection(range, { timeSec, trackId: row?.trackId })) return false

    // One move at a time: a press while the last drop is still being committed is taken and ignored.
    if (moving) return true
    gesture = { range, press: timelineLanePressOf(event), surface, copy: isCopyDragModifier(event), ghosts: undefined, destinationSec: range.startSec }
    drag.onPointerDown(event)

    return true
  }

  return { onLanePointerDown, destination }
}
