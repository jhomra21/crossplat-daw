import { describe, expect, test } from 'bun:test'
import { createSignal } from 'solid-js';
import { createFlushedRoot as createRoot, flushChain } from '~/test-support/create-flushed-root';

import { useTimelineViewport } from './useTimelineViewport'

class TestElement {}

class TestTimelineElement extends TestElement {
  clientWidth = 1_000
  private currentScrollLeft = 0
  private scrollListener: (() => void) | undefined
  scrollWrites = 0

  get scrollLeft() {
    return this.currentScrollLeft
  }

  set scrollLeft(value: number) {
    this.scrollWrites += 1
    this.currentScrollLeft = value
  }

  addEventListener(type: 'scroll', listener: () => void) {
    if (type === 'scroll') this.scrollListener = listener
  }

  removeEventListener(type: 'scroll', listener: () => void) {
    if (type === 'scroll' && this.scrollListener === listener) {
      this.scrollListener = undefined
    }
  }

  dispatchScroll() {
    this.scrollListener?.()
  }

  getBoundingClientRect() {
    return { left: 100 }
  }
}

class TestResizeObserver {
  static current: TestResizeObserver | undefined
  private readonly callback: (entries: ResizeObserverEntry[]) => void

  constructor(callback: (entries: ResizeObserverEntry[]) => void) {
    this.callback = callback
    TestResizeObserver.current = this
  }

  observe(_target: Element) {}

  disconnect() {
    if (TestResizeObserver.current === this) TestResizeObserver.current = undefined
  }

  dispatchResize() {
    this.callback([])
  }
}

const flushEffects = async () => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  await Promise.resolve()
}

describe('useTimelineViewport scroll position', () => {
  test('the element scrolls to the start that zoom, project and resize set, and its own scrolling is not written back', async () => {
    const previousElement = globalThis.Element
    const previousResizeObserver = globalThis.ResizeObserver
    const previousRequestAnimationFrame = globalThis.requestAnimationFrame
    const previousCancelAnimationFrame = globalThis.cancelAnimationFrame
    const rafCallbacks: FrameRequestCallback[] = []
    Reflect.set(globalThis, 'Element', TestElement)
    Reflect.set(globalThis, 'ResizeObserver', TestResizeObserver)
    Reflect.set(globalThis, 'requestAnimationFrame', (callback: FrameRequestCallback) => {
      rafCallbacks.push(callback)

      return rafCallbacks.length
    })
    Reflect.set(globalThis, 'cancelAnimationFrame', () => {})

    try {
      await new Promise<void>((resolve, reject) => createRoot((dispose) => {
        const [scope, setScope] = createSignal('project-1')
        const [pixelsPerSecond, setPixelsPerSecond] = createSignal(100 / 3)
        const element = new TestTimelineElement()

        const viewport = useTimelineViewport({
          persistenceScope: scope,
          pixelsPerSecond,
          previewPixelsPerSecond: setPixelsPerSecond,
          commitPixelsPerSecond: setPixelsPerSecond,
          durationSec: () => 30,
          canZoom: () => true,
        })

        viewport.bind(element)

        void (async () => {
          viewport.zoomIn()
          flushChain()
          const rangeAfterImmediateZoom = viewport.visibleRange()
          expect(rangeAfterImmediateZoom.startSec).toBeCloseTo(3)
          expect(rangeAfterImmediateZoom.endSec).toBeCloseTo(27)

          await flushEffects()
          expect(viewport.visibleRange()).toEqual(rangeAfterImmediateZoom)
          expect(element.scrollLeft).toBeCloseTo(3 * 1_000 / 24)

          setScope('project-2')
          flushChain()
          expect(viewport.visibleRange().startSec).toBe(0)
          expect(viewport.visibleRange().endSec).toBeCloseTo(24)

          expect(element.scrollLeft).toBe(0)
          expect(viewport.usableWidth()).toBe(1_000)

          const rangeBeforeWheel = viewport.visibleRange()
          viewport.onWheel({
            ctrlKey: true,
            metaKey: false,
            deltaY: -100,
            deltaMode: 0,
            clientX: 400,
            preventDefault: () => {},
          })
          const callback = rafCallbacks.shift()
          callback?.(0)
          await flushEffects()

          expect(viewport.visibleRange()).not.toEqual(rangeBeforeWheel)
          expect(element.scrollLeft).toBeCloseTo(viewport.visibleRange().startSec * 1_000 / viewport.visibleDurationSec())

          element.clientWidth = 800
          TestResizeObserver.current?.dispatchResize()
          flushChain()
          expect(viewport.usableWidth()).toBe(800)

          const writesBeforeScroll = element.scrollWrites
          const drawnBeforeScroll = viewport.view.drawn
          const rangeBeforeScroll = viewport.visibleRange()
          element.scrollLeft += 2
          element.dispatchScroll()
          flushChain()
          expect(viewport.visibleRange().startSec).toBeCloseTo(rangeBeforeScroll.startSec + 2 * viewport.visibleDurationSec() / 800)
          // Only the test wrote: the position the browser already has is not set again.
          expect(element.scrollWrites).toBe(writesBeforeScroll + 1)
          expect(viewport.view.drawn).toBe(drawnBeforeScroll)

          dispose()
          resolve()
        })().catch((error) => {
          dispose()
          reject(error)
        })
      }))
    } finally {
      Reflect.set(globalThis, 'Element', previousElement)
      Reflect.set(globalThis, 'ResizeObserver', previousResizeObserver)
      Reflect.set(globalThis, 'requestAnimationFrame', previousRequestAnimationFrame)
      Reflect.set(globalThis, 'cancelAnimationFrame', previousCancelAnimationFrame)
    }
  })
})
