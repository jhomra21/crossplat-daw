import { createEffect, createMemo, createRenderEffect, createSignal, onCleanup, type Accessor, untrack } from 'solid-js'

import {
  minimumVisibleDuration,
  normalizeTimelineRange,
  normalizeWheelZoomFactor,
  pixelsPerSecondForRange,
  ZOOM_STEP_FACTOR,
  zoomRangeAtAnchor,
  type TimelineRange,
} from '~/lib/timeline-view'
import { WHEEL_IDLE_MS } from '~/lib/wheel-idle'
import {
  clampedVisibleStartSec,
  createTimelineViewport,
  drawnTimelineWindow,
  MAX_PIXELS_PER_SECOND,
  MOUNTED_PHASE_PX,
  timelineContentWidthPx,
  timelineRunwayOriginPx,
  timelineRunwayWidthPx,
} from '~/lib/timeline-viewport-geometry'
import {
  beginPerformanceBenchmark,
  endPerformanceBenchmark,
  incrementPerformanceBenchmarkCounter,
  setPerformanceBenchmarkGauge,
} from '~/lib/performance-benchmark-telemetry'

type UseTimelineViewportOptions = {
  persistenceScope: Accessor<string>
  pixelsPerSecond: Accessor<number>
  previewPixelsPerSecond: (value: number) => void
  commitPixelsPerSecond: (value: number) => void
  durationSec: Accessor<number>
  canZoom: () => boolean
  onManualNavigation?: () => void
}

type TimelineScrollElement = {
  clientWidth: number
  scrollLeft: number
  addEventListener: (
    type: 'scroll',
    listener: () => void,
    options?: AddEventListenerOptions,
  ) => void
  removeEventListener: (type: 'scroll', listener: () => void) => void
  getBoundingClientRect: () => Pick<DOMRect, 'left'>
}

type TimelineWheelEvent = Pick<
  WheelEvent,
  'ctrlKey' | 'metaKey' | 'deltaY' | 'deltaMode' | 'clientX' | 'preventDefault'
>

export function useTimelineViewport(options: UseTimelineViewportOptions) {
  // The scroll, wheel and zoom handlers read the start and width they just wrote, so those are plain variables; the
  // signals only publish them to the UI.
  let visibleStart = 0
  let liveWidthPx = 0
  const [visibleStartSec, publishVisibleStartSec] = createSignal(visibleStart)
  const [viewportWidth, publishViewportWidth] = createSignal(liveWidthPx)

  const setVisibleStartSec = (startSec: number) => {
    visibleStart = startSec
    publishVisibleStartSec(startSec)
  }

  const setViewportWidth = (widthPx: number) => {
    liveWidthPx = widthPx
    publishViewportWidth(widthPx)
  }

  let element: TimelineScrollElement | undefined
  let observer: ResizeObserver | undefined
  let wheelCommitTimeout: ReturnType<typeof setTimeout> | undefined
  let wheelFrame: number | undefined
  let pendingWheel: { deltaY: number; deltaMode: number; clientX: number } | undefined
  // The scroll position last read from or written to the element.
  let physicalLeftPx = 0
  let viewportGeneration = 0
  const previousZoomRanges: TimelineRange[] = []

  const rememberPreviousZoomRange = () => {
    if (previousZoomRanges.length === 64) previousZoomRanges.shift()
    previousZoomRanges.push(viewportOf(visibleStart, liveWidthPx).visibleRange)
  }

  const viewportOf = (startSec: number, widthPx: number) => createTimelineViewport({
    visibleStartSec: startSec,
    viewportWidthPx: widthPx,
    pixelsPerSecond: options.pixelsPerSecond(),
    durationSec: options.durationSec(),
  })

  const contentWidthPx = () => timelineContentWidthPx(options.durationSec(), options.pixelsPerSecond(), viewportWidth())
  const runwayWidthPx = createMemo(() => timelineRunwayWidthPx(contentWidthPx(), viewportWidth()))

  const visibleStartPx = () => clampedVisibleStartSec({
    visibleStartSec: visibleStartSec(),
    viewportWidthPx: viewportWidth(),
    pixelsPerSecond: options.pixelsPerSecond(),
    durationSec: options.durationSec(),
  }) * options.pixelsPerSecond()

  // The project position of the runway's left end. It moves only when the view nears the end of a runway shorter than the project.
  const runwayOriginPx = createMemo<number>((previous) => timelineRunwayOriginPx({
    previousOriginPx: previous ?? 0,
    visibleStartPx: visibleStartPx(),
    viewportWidthPx: viewportWidth(),
    contentWidthPx: contentWidthPx(),
  }))

  // Everything on the lanes is drawn for this window. Scrolling inside it moves finished pixels and runs no drawing code.
  const windowAt = (phasePx: number) => createMemo(() => drawnTimelineWindow({
    visibleStartPx: visibleStartPx(),
    viewportWidthPx: viewportWidth(),
    contentWidthPx: contentWidthPx(),
    runwayOriginPx: runwayOriginPx(),
    pixelsPerSecond: options.pixelsPerSecond(),
    phasePx,
  }), { equals: (a, b) => a.startSec === b.startSec && a.endSec === b.endSec && a.leftPx === b.leftPx && a.widthPx === b.widthPx })

  const drawn = windowAt(0)

  // The clips that have an element. It moves between two moves of the drawn window, so a scroll does not do both in one frame.
  const mounted = windowAt(MOUNTED_PHASE_PX)

  const runwayRange = createMemo(() => ({
    startSec: runwayOriginPx() / options.pixelsPerSecond(),
    endSec: (runwayOriginPx() + runwayWidthPx()) / options.pixelsPerSecond(),
  }), { equals: (a, b) => a.startSec === b.startSec && a.endSec === b.endSec })

  // Runs after the runway has its new width, so the browser does not cut the position to the old one.
  createEffect(
    () => ({ leftPx: visibleStartPx() - runwayOriginPx(), runwayWidthPx: runwayWidthPx() }),
    ({ leftPx }) => {
      if (!element || Math.abs(leftPx - physicalLeftPx) < 0.5) return
      physicalLeftPx = leftPx
      element.scrollLeft = leftPx
    },
  )

  const clearWheelCommit = () => {
    if (!wheelCommitTimeout) return
    clearTimeout(wheelCommitTimeout)
    wheelCommitTimeout = undefined
  }

  const resetForPersistenceScopeChange = () => {
    clearWheelCommit()
    previousZoomRanges.length = 0
    setVisibleStartSec(0)
  }

  createRenderEffect(
    options.persistenceScope,
    () => untrack(resetForPersistenceScopeChange),
    { defer: true },
  )

  const measureWidth = () => {
    if (!element) return
    setViewportWidth(Math.max(0, element.clientWidth))
  }

  const updateScrollLeft = () => {
    if (!element) return
    const leftPx = element.scrollLeft

    // Our own writes come back as scroll events, rounded to device pixels.
    if (Math.abs(leftPx - physicalLeftPx) < 0.5) return
    physicalLeftPx = leftPx
    options.onManualNavigation?.()
    setVisibleStartSec((runwayOriginPx() + leftPx) / options.pixelsPerSecond())
  }

  const bind = (next: TimelineScrollElement) => {
    if (element === next) return
    clearWheelCommit()

    if (element) element.removeEventListener('scroll', updateScrollLeft)
    observer?.disconnect()
    element = next
    observer = new ResizeObserver(measureWidth)

    if (next instanceof Element) observer.observe(next)
    next.addEventListener('scroll', updateScrollLeft, { passive: true })
    physicalLeftPx = next.scrollLeft
    measureWidth()
  }

  const visibleDurationSec = () => (
    liveWidthPx / Math.max(1e-9, options.pixelsPerSecond())
  )

  const viewport = createMemo(() => viewportOf(visibleStartSec(), viewportWidth()))

  // Getters, not values: the live range changes on every scroll event, and a reader of the drawn window must not follow it.
  const view = {
    get visibleRange() { return viewport().visibleRange },
    get drawn() { return drawn() },
    get mounted() { return mounted() },
    get width() { return viewportWidth() },
    get runwayWidth() { return runwayWidthPx() },
    get runwayRange() { return runwayRange() },
    timeToX: (timeSec: number) => timeSec * options.pixelsPerSecond() - runwayOriginPx(),
    xToTime: (viewportX: number) => viewport().xToTime(viewportX),
    previewVisibleRange: (range: TimelineRange) => { applyVisibleRange(range, false) },
    commitVisibleRange: (range: TimelineRange) => { applyVisibleRange(range, true) },
    onWheel: (event: TimelineWheelEvent) => onWheel(event),
  }

  const applyVisibleRange = (range: TimelineRange, commit: boolean, isWheelPreview = false) => {
    options.onManualNavigation?.()
    const benchmarkStartedAt = beginPerformanceBenchmark()
    incrementPerformanceBenchmarkCounter('timeline.viewport-computations')
    const minimumDuration = minimumVisibleDuration(liveWidthPx)
    const normalizedRange = normalizeTimelineRange(range, options.durationSec(), minimumDuration)
    const nextScale = pixelsPerSecondForRange(normalizedRange, liveWidthPx)

    if (commit) options.commitPixelsPerSecond(nextScale)
    else options.previewPixelsPerSecond(nextScale)
    setVisibleStartSec(normalizedRange.startSec)

    if (!isWheelPreview) clearWheelCommit()
    setPerformanceBenchmarkGauge('timeline.pixels-per-second', nextScale)
    setPerformanceBenchmarkGauge('timeline.visible-start-sec', normalizedRange.startSec)
    setPerformanceBenchmarkGauge('timeline.visible-end-sec', normalizedRange.endSec)
    viewportGeneration += 1
    setPerformanceBenchmarkGauge('timeline.viewport-generation', viewportGeneration)
    endPerformanceBenchmark('timeline.viewport', benchmarkStartedAt)

    return nextScale
  }

  const zoomAtPointer = (viewportX: number, factor: number, commit: boolean, isWheelPreview = false) => {
    if (!isWheelPreview) clearWheelCommit()

    if (!options.canZoom()) return
    const range = viewportOf(visibleStart, liveWidthPx).visibleRange

    const next = zoomRangeAtAnchor(
      range,
      liveWidthPx > 0 ? viewportX / liveWidthPx : 0.5,
      factor,
      options.durationSec(),
      liveWidthPx / MAX_PIXELS_PER_SECOND,
    )

    return applyVisibleRange(next, commit, isWheelPreview)
  }

  const rememberZoom = (zoom: () => number | undefined) => {
    if (!options.canZoom() || liveWidthPx <= 0) return
    rememberPreviousZoomRange()
    zoom()
  }

  const zoomIn = () => rememberZoom(() => zoomAtPointer(liveWidthPx / 2, ZOOM_STEP_FACTOR, true))
  const zoomOut = () => rememberZoom(() => zoomAtPointer(liveWidthPx / 2, 1 / ZOOM_STEP_FACTOR, true))

  const zoomToSelection = (range: TimelineRange) => {
    if (!options.canZoom() || liveWidthPx <= 0) return
    rememberPreviousZoomRange()
    applyVisibleRange(range, true)
  }

  const zoomPrevious = () => {
    if (!options.canZoom()) return
    const previous = previousZoomRanges.pop()

    if (previous) applyVisibleRange(previous, true)
  }

  const zoomToFit = () => {
    clearWheelCommit()

    if (!options.canZoom()) return
    applyVisibleRange({ startSec: 0, endSec: options.durationSec() }, true)
  }

  const setVisibleStart = (startSec: number) => {
    const nextStart = Math.min(
      Math.max(0, Number.isFinite(startSec) ? startSec : 0),
      Math.max(0, options.durationSec() - visibleDurationSec()),
    )

    setVisibleStartSec(nextStart)
  }

  const flushWheel = () => {
    wheelFrame = undefined
    const event = pendingWheel
    pendingWheel = undefined

    if (!event) return
    const rect = element?.getBoundingClientRect()

    const viewportX = rect
      ? Math.min(liveWidthPx, Math.max(0, event.clientX - rect.left))
      : liveWidthPx / 2

    const previewedScale = zoomAtPointer(
      viewportX,
      normalizeWheelZoomFactor(event.deltaY, event.deltaMode),
      false,
      true,
    )

    if (previewedScale === undefined) return
    clearWheelCommit()
    // Wheel events have no terminal event. One timer commits the settled scale.
    wheelCommitTimeout = setTimeout(() => {
      wheelCommitTimeout = undefined
      options.commitPixelsPerSecond(previewedScale)
    }, WHEEL_IDLE_MS)
  }

  const onWheel = (event: TimelineWheelEvent) => {
    if (!event.ctrlKey && !event.metaKey) return
    event.preventDefault()
    const previous = pendingWheel
    pendingWheel = {
      deltaY: (previous?.deltaY ?? 0) + event.deltaY,
      deltaMode: event.deltaMode,
      clientX: event.clientX,
    }

    if (wheelFrame === undefined) {
      // Coalesce high-frequency trackpad events to one expensive viewport update
      // per frame; cleanup below cancels the scheduled frame deterministically.
      wheelFrame = requestAnimationFrame(flushWheel)
    }
  }

  onCleanup(() => {
    if (element) element.removeEventListener('scroll', updateScrollLeft)
    observer?.disconnect()
    clearWheelCommit()
    pendingWheel = undefined

    if (wheelFrame !== undefined) cancelAnimationFrame(wheelFrame)
  })

  return {
    bind,
    view,
    visibleRange: () => viewport().visibleRange,
    setVisibleStart,
    usableWidth: viewportWidth,
    visibleDurationSec,
    zoomIn,
    zoomOut,
    zoomToSelection,
    zoomPrevious,
    zoomToFit,
    onWheel,
  }
}
