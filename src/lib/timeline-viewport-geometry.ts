export const MAX_PIXELS_PER_SECOND = 480_000

type TimelineViewportGeometry = {
  visibleStartSec: number
  viewportWidthPx: number
  pixelsPerSecond: number
  durationSec: number
}

export type TimelineViewportRange = {
  startSec: number
  endSec: number
}

type TimelineViewportProjection = {
  leftPx: number
  widthPx: number
}

type TimelineClipViewportSlice = {
  startSec: number
  endSec: number
  startPx: number
  widthPx: number
  hasLeftBoundary: boolean
  hasRightBoundary: boolean
}

export type TimelineViewport = {
  visibleRange: TimelineViewportRange
  xToTime: (x: number) => number
}

// The part of the lanes that is drawn: the view, a margin on both sides, and the step of half a margin it moves in. `leftPx` is its place on the runway.
export type DrawnTimelineWindow = TimelineViewportRange & TimelineViewportProjection & {
  // The latest start the view can have before the window moves.
  viewStartMaxSec: number
}

const DRAWN_MARGIN_PX = 256

// Half a step.
export const MOUNTED_PHASE_PX = 64
export const DRAWN_ROWS_MARGIN_PX = 128

// Browsers lose sub-pixel precision and then whole elements at large coordinates, so a wider project scrolls through a window of this width.
export const TIMELINE_RUNWAY_MAX_WIDTH_PX = 200_000
const RUNWAY_EDGE_PX = 20_000

const finiteNonNegative = (value: number) => Number.isFinite(value) && value >= 0

const safePixelsPerSecond = (value: number) => (
  Number.isFinite(value) && value > 0
    ? Math.min(MAX_PIXELS_PER_SECOND, value)
    : 1
)

const safeGeometry = (input: TimelineViewportGeometry) => ({
  visibleStartSec: finiteNonNegative(input.visibleStartSec) ? input.visibleStartSec : 0,
  viewportWidthPx: finiteNonNegative(input.viewportWidthPx) ? input.viewportWidthPx : 0,
  pixelsPerSecond: safePixelsPerSecond(input.pixelsPerSecond),
  durationSec: finiteNonNegative(input.durationSec) ? input.durationSec : 0,
})

export const visibleDurationSec = (input: TimelineViewportGeometry) => {
  const geometry = safeGeometry(input)

  return geometry.viewportWidthPx / geometry.pixelsPerSecond
}

export const clampedVisibleStartSec = (input: TimelineViewportGeometry) => {
  const geometry = safeGeometry(input)
  const duration = visibleDurationSec(geometry)

  return Math.min(Math.max(0, geometry.visibleStartSec), Math.max(0, geometry.durationSec - duration))
}

export const visibleEndSec = (input: TimelineViewportGeometry) => (
  Math.min(safeGeometry(input).durationSec, clampedVisibleStartSec(input) + visibleDurationSec(input))
)

export const viewportXToTime = (input: TimelineViewportGeometry, viewportX: number) => (
  clampedVisibleStartSec(input) + Math.max(0, Number.isFinite(viewportX) ? viewportX : 0) / safePixelsPerSecond(input.pixelsPerSecond)
)

export const projectTimelineTimeToViewport = (input: TimelineViewportGeometry, timeSec: number) => {
  const geometry = safeGeometry(input)
  const startSec = clampedVisibleStartSec(geometry)
  const endSec = startSec + visibleDurationSec(geometry)

  if (!Number.isFinite(timeSec) || timeSec < startSec || timeSec > endSec) return null

  return Math.max(0, Math.min(geometry.viewportWidthPx, (timeSec - startSec) * geometry.pixelsPerSecond))
}

export const timelineContentWidthPx = (durationSec: number, pixelsPerSecond: number, viewportWidthPx: number) => (
  Math.max(viewportWidthPx, durationSec * safePixelsPerSecond(pixelsPerSecond))
)

export const timelineRunwayWidthPx = (contentWidthPx: number, viewportWidthPx: number) => (
  Math.min(contentWidthPx, Math.max(viewportWidthPx, TIMELINE_RUNWAY_MAX_WIDTH_PX))
)

export const timelineRunwayOriginPx = (input: {
  previousOriginPx: number
  visibleStartPx: number
  viewportWidthPx: number
  contentWidthPx: number
}) => {
  const runwayWidthPx = timelineRunwayWidthPx(input.contentWidthPx, input.viewportWidthPx)
  const maxOriginPx = input.contentWidthPx - runwayWidthPx
  const originPx = Math.min(input.previousOriginPx, maxOriginPx)
  const leftPx = input.visibleStartPx - originPx
  const maxLeftPx = runwayWidthPx - input.viewportWidthPx

  const roomBefore = originPx <= 0 ? leftPx >= 0 : leftPx >= RUNWAY_EDGE_PX
  const roomAfter = originPx >= maxOriginPx ? leftPx <= maxLeftPx : leftPx <= maxLeftPx - RUNWAY_EDGE_PX

  if (roomBefore && roomAfter) return Math.max(0, originPx)

  return Math.max(0, Math.min(maxOriginPx, Math.round(input.visibleStartPx - maxLeftPx / 2)))
}

// The size depends only on the view, so scrolling never resizes what is drawn. `phasePx` shifts the positions at which the span moves.
export const drawnSpanPx = (input: { viewStartPx: number; viewSizePx: number; contentSizePx: number; marginPx: number; phasePx?: number }) => {
  const phasePx = input.phasePx ?? 0
  const stepPx = input.marginPx / 2
  const stepStartPx = Math.floor((input.viewStartPx + phasePx) / stepPx) * stepPx - phasePx
  const sizePx = Math.ceil(Math.min(input.contentSizePx, input.viewSizePx + stepPx + 2 * input.marginPx))

  return {
    startPx: Math.max(0, Math.min(Math.floor(input.contentSizePx - sizePx), stepStartPx - input.marginPx)),
    sizePx,
    viewStartMaxPx: stepStartPx + stepPx,
  }
}

export const drawnTimelineWindow = (input: {
  visibleStartPx: number
  viewportWidthPx: number
  contentWidthPx: number
  runwayOriginPx: number
  pixelsPerSecond: number
  phasePx?: number
}): DrawnTimelineWindow => {
  const { startPx, sizePx, viewStartMaxPx } = drawnSpanPx({ viewStartPx: input.visibleStartPx, viewSizePx: input.viewportWidthPx, contentSizePx: input.contentWidthPx, marginPx: DRAWN_MARGIN_PX, phasePx: input.phasePx })

  return {
    startSec: startPx / input.pixelsPerSecond,
    endSec: (startPx + sizePx) / input.pixelsPerSecond,
    viewStartMaxSec: viewStartMaxPx / input.pixelsPerSecond,
    leftPx: startPx - input.runwayOriginPx,
    widthPx: sizePx,
  }
}

export const createTimelineViewport = (input: TimelineViewportGeometry): TimelineViewport => {
  const geometry = safeGeometry(input)
  const startSec = clampedVisibleStartSec(geometry)
  const visibleDuration = visibleDurationSec(geometry)
  const endSec = Math.min(geometry.durationSec, startSec + visibleDuration)

  return {
    visibleRange: { startSec, endSec },
    xToTime: (x) => viewportXToTime(geometry, x),
  }
}

export const intersectTimelineRangeWithViewport = (input: {
  range: TimelineViewportRange
  visibleStartSec: number
  viewportWidthPx: number
  pixelsPerSecond: number
}): TimelineViewportProjection | null => {
  const visibleStartSec = finiteNonNegative(input.visibleStartSec) ? input.visibleStartSec : 0
  const viewportWidthPx = finiteNonNegative(input.viewportWidthPx) ? input.viewportWidthPx : 0
  const pixelsPerSecond = safePixelsPerSecond(input.pixelsPerSecond)
  const rangeStartSec = Math.min(input.range.startSec, input.range.endSec)
  const rangeEndSec = Math.max(input.range.startSec, input.range.endSec)

  if (!Number.isFinite(rangeStartSec) || !Number.isFinite(rangeEndSec) || rangeEndSec <= rangeStartSec) return null
  const visibleEndSec = visibleStartSec + viewportWidthPx / pixelsPerSecond
  const startSec = Math.max(visibleStartSec, rangeStartSec)
  const endSec = Math.min(visibleEndSec, rangeEndSec)

  if (endSec <= startSec) return null
  const leftPx = Math.max(0, Math.min(viewportWidthPx, (startSec - visibleStartSec) * pixelsPerSecond))
  const rightPx = Math.max(leftPx, Math.min(viewportWidthPx, (endSec - visibleStartSec) * pixelsPerSecond))

  if (rightPx <= leftPx) return null

  return { leftPx, widthPx: rightPx - leftPx }
}

export const getTimelineClipViewportSlice = (input: {
  clipStartSec: number
  clipDurationSec: number
  visibleRange: TimelineViewportRange
  pixelsPerSecond: number
}): TimelineClipViewportSlice | null => {
  const clipEndSec = input.clipStartSec + input.clipDurationSec
  const startSec = Math.max(input.clipStartSec, input.visibleRange.startSec)
  const endSec = Math.min(clipEndSec, input.visibleRange.endSec)

  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) return null
  const pixelsPerSecond = safePixelsPerSecond(input.pixelsPerSecond)

  return {
    startSec,
    endSec,
    startPx: (startSec - input.visibleRange.startSec) * pixelsPerSecond,
    widthPx: (endSec - startSec) * pixelsPerSecond,
    hasLeftBoundary: input.clipStartSec >= input.visibleRange.startSec
      && input.clipStartSec <= input.visibleRange.endSec,
    hasRightBoundary: clipEndSec >= input.visibleRange.startSec
      && clipEndSec <= input.visibleRange.endSec,
  }
}
