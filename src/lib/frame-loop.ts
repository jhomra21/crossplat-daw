// The one requestAnimationFrame of the page's painters. A frame is requested only by invalidate() or by a painter that reports
// an animation still running (it returns true); stop() cancels the frame when no painter is left. No timer, no interval, no
// polling: a page that receives nothing requests nothing, and a hidden page (no frames fire) holds one request and at most one
// entry per painter however many invalidations arrive.
// The dirty set, the running batch and the handle are module state shared by every painter; framePainter is the only way in.
type FramePaint = (nowMs: number) => boolean | void

type Painter = { paint: FramePaint; live: boolean }

let dirty = new Set<Painter>()
let running = new Set<Painter>()
let handle: number | undefined

const requestFrame = () => {
  if (handle === undefined) handle = requestAnimationFrame(frame)
}

const frame = (nowMs: number) => {
  handle = undefined
  running = dirty
  dirty = new Set()

  try {
    for (const painter of running) {
      running.delete(painter)

      if (painter.paint(nowMs) === true && painter.live) dirty.add(painter)
    }
  } finally {
    // A painter that threw leaves the ones behind it unpainted; they stay dirty for the next frame.
    for (const painter of running) dirty.add(painter)
    running.clear()

    if (dirty.size > 0) requestFrame()
  }
}

export const framePainter = (paint: FramePaint) => {
  const painter: Painter = { paint, live: true }

  return {
    invalidate: () => {
      if (!painter.live) return

      dirty.add(painter)
      requestFrame()
    },
    stop: () => {
      painter.live = false
      dirty.delete(painter)
      running.delete(painter)

      if (dirty.size === 0 && running.size === 0 && handle !== undefined) {
        cancelAnimationFrame(handle)
        handle = undefined
      }
    },
  }
}

// A painter that wants every frame until unsubscribed.
export const subscribeFrame = (listener: (nowMs: number) => void) => {
  const painter = framePainter((nowMs) => {
    listener(nowMs)

    return true
  })

  painter.invalidate()

  return painter.stop
}
