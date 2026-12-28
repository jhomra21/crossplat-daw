// Pointer, key and span helpers shared by the time-selection editing fixtures. The fixtures wait for the page to settle; the product code under test never polls.
import { isMacPlatform } from '~/lib/runtime'

HTMLElement.prototype.setPointerCapture = () => undefined

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export const settle = async (check: () => boolean | Promise<boolean>) => {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await check()) return true
    await sleep(25)
  }

  return false
}

export const tolerance = 0.06

export type Point = { x: number; y: number }

export type Span = { start: number; end: number }

export type Modifiers = { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; pointerType?: 'mouse' | 'touch' }

// The key that turns a drag into a copy on the platform the page runs on: Option on Mac, Ctrl elsewhere.
export const copyModifiers: Modifiers = isMacPlatform() ? { altKey: true } : { ctrlKey: true }

const userAgents = {
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
}

// Runs a gesture as if the page were on that platform; the product reads the user agent when each event arrives.
export const onPlatform = async <T>(platform: keyof typeof userAgents, run: () => Promise<T>) => {
  Object.defineProperty(navigator, 'userAgent', { configurable: true, get: () => userAgents[platform] })

  try {
    return await run()
  } finally {
    Reflect.deleteProperty(navigator, 'userAgent')
  }
}

export const pointer = (target: EventTarget, type: string, x: number, y: number, modifiers: Modifiers = {}) => target.dispatchEvent(new PointerEvent(type, {
  bubbles: true, cancelable: true, composed: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, isPrimary: true, pointerId: 1,
  pointerType: modifiers.pointerType ?? 'mouse', clientX: x, clientY: y, shiftKey: modifiers.shiftKey ?? false, ctrlKey: modifiers.ctrlKey ?? false, altKey: modifiers.altKey ?? false,
}))

// `midway` runs once, after half of the moves, so a scenario can change the project while the pointer is still down.
export const drag = async (from: Point, to: Point, options: Modifiers & { midway?: () => Promise<void> } = {}) => {
  pointer(document.elementFromPoint(from.x, from.y) ?? document.body, 'pointerdown', from.x, from.y, options)

  for (let step = 1; step <= 6; step++) {
    pointer(window, 'pointermove', from.x + (to.x - from.x) * step / 6, from.y + (to.y - from.y) * step / 6, options)
    await sleep(30)

    if (step === 3) await options.midway?.()
  }

  pointer(window, 'pointerup', to.x, to.y, options)
  await sleep(150)
}

export const key = (letter: string, shiftKey = false) => window.dispatchEvent(new KeyboardEvent('keydown', {
  key: letter, code: 'Key' + letter.toUpperCase(), metaKey: true, ctrlKey: true, shiftKey, bubbles: true, cancelable: true, composed: true,
}))

export const near = (a: number, b: number, within = tolerance) => Math.abs(a - b) <= within
export const round = (value: number) => Math.round(value * 1000) / 1000

export const merge = (spans: Span[]) => spans.slice().sort((a, b) => a.start - b.start).reduce<Span[]>((merged, span) => {
  const last = merged[merged.length - 1]

  if (last && span.start <= last.end + 0.01) last.end = Math.max(last.end, span.end)
  else merged.push({ ...span })

  return merged
}, [])

export const sameSpans = (a: Span[], b: Span[]) => a.length === b.length && a.every((span, index) => near(span.start, b[index]?.start ?? Number.NaN) && near(span.end, b[index]?.end ?? Number.NaN))
