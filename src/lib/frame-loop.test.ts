import { afterEach, beforeEach, expect, test } from 'bun:test'
import { framePainter, subscribeFrame } from '~/lib/frame-loop'

type Pending = { id: number; callback: FrameRequestCallback }

let pending: Pending[] = []
let requests = 0
let cancels = 0
let nextId = 1
let stops: (() => void)[] = []
const previousRequest = globalThis.requestAnimationFrame
const previousCancel = globalThis.cancelAnimationFrame

beforeEach(() => {
  pending = []
  requests = 0
  cancels = 0
  nextId = 1
  stops = []
  globalThis.requestAnimationFrame = (callback) => {
    requests += 1
    pending.push({ id: nextId, callback })

    return nextId++
  }

  globalThis.cancelAnimationFrame = (id) => {
    cancels += 1
    pending = pending.filter((entry) => entry.id !== id)
  }
})

afterEach(() => {
  for (const stop of stops) stop()
  globalThis.requestAnimationFrame = previousRequest
  globalThis.cancelAnimationFrame = previousCancel
})

// Painters are stopped after each test so module state never leaks between cases.
const painter = (paint: (nowMs: number) => boolean | void) => {
  const created = framePainter(paint)

  stops.push(created.stop)

  return created
}

const fireFrame = (nowMs = 0) => {
  const next = pending.shift()

  if (next) next.callback(nowMs)
}

test('two invalidations before the frame request one frame and paint once', () => {
  let paints = 0
  const a = painter(() => { paints += 1 })

  a.invalidate()
  a.invalidate()
  expect(requests).toBe(1)
  fireFrame()
  expect(paints).toBe(1)
})

test('two painters invalidated in one frame share one frame request', () => {
  const painted: string[] = []
  const a = painter(() => { painted.push('a') })
  const b = painter(() => { painted.push('b') })

  a.invalidate()
  b.invalidate()
  expect(requests).toBe(1)
  fireFrame()
  expect(painted).toEqual(['a', 'b'])
})

test('a paint that returns nothing requests no further frame', () => {
  const a = painter(() => {})

  a.invalidate()
  fireFrame()
  expect(requests).toBe(1)
  expect(pending).toHaveLength(0)
})

test('a painter returning true gets the next frame, and none once it returns false', () => {
  let paints = 0

  const a = painter(() => {
    paints += 1

    return paints < 3
  })

  a.invalidate()
  fireFrame()
  fireFrame()
  fireFrame()
  expect(paints).toBe(3)
  expect(requests).toBe(3)
  expect(pending).toHaveLength(0)
})

test('an invalidation made during a paint lands in the next frame', () => {
  const painted: string[] = []

  const a = painter(() => {
    painted.push('a')

    if (painted.length > 1) return

    b.invalidate()
    a.invalidate()
  })

  const b = painter(() => { painted.push('b') })

  a.invalidate()
  fireFrame()
  expect(painted).toEqual(['a'])
  expect(pending).toHaveLength(1)
  fireFrame()
  expect(painted).toEqual(['a', 'b', 'a'])
})

test('stop with a frame pending cancels it when it was the last painter and never paints', () => {
  let paints = 0
  const a = painter(() => { paints += 1 })

  a.invalidate()
  a.stop()
  expect(cancels).toBe(1)
  expect(pending).toHaveLength(0)
  fireFrame()
  expect(paints).toBe(0)
})

test('stopping painter B from inside painter A keeps B from painting in that frame', () => {
  let bPaints = 0
  const a = painter(() => { b.stop() })
  const b = painter(() => { bPaints += 1 })

  a.invalidate()
  b.invalidate()
  fireFrame()
  expect(bPaints).toBe(0)
})

test('a throwing painter does not strand the loop or the painters behind it', () => {
  let bPaints = 0
  let fail = true
  const a = painter(() => { if (fail) throw new Error('paint failed') })
  const b = painter(() => { bPaints += 1 })

  a.invalidate()
  b.invalidate()
  expect(() => fireFrame()).toThrow('paint failed')
  expect(bPaints).toBe(0)
  fail = false
  fireFrame()
  expect(bPaints).toBe(1)
  a.invalidate()
  expect(pending).toHaveLength(1)
})

test('a thousand invalidations while no frame fires make one request', () => {
  const a = painter(() => {})

  for (let index = 0; index < 1000; index += 1) a.invalidate()
  expect(requests).toBe(1)
})

test('invalidate after stop requests no frame', () => {
  const a = painter(() => {})

  a.stop()
  a.invalidate()
  expect(requests).toBe(0)
})

test('the painter receives the animation frame timestamp', () => {
  const seen: number[] = []
  const a = painter((nowMs) => { seen.push(nowMs) })

  a.invalidate()
  fireFrame(1234.5)
  expect(seen).toEqual([1234.5])
})

test('subscribeFrame paints every frame until unsubscribed, then cancels the pending frame', () => {
  let paints = 0
  const stop = subscribeFrame(() => { paints += 1 })

  stops.push(stop)
  fireFrame()
  fireFrame()
  expect(paints).toBe(2)
  stop()
  expect(pending).toHaveLength(0)
})
