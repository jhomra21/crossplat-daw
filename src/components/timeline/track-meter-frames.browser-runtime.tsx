// Page side of the meter frame check (driver: track-meter-frames.browser.test.ts). The real TrackSidebar of 30 tracks and the master is fed
// batches at the Mac host's rate (about 94 a second) while a MutationObserver counts what the meters write to the DOM.
import { emitBatch, trackIds, type Levels } from './meter-clip-indicator.browser-runtime'

const batchIntervalMs = 1000 / 94
const playMs = 5000

// The painted height of a bar may differ from its level by this much.
const heightToleranceCssPx = 1

// The page's own frame requests are counted from here; the fixture waits on the real one so its waits are not counted.
const nativeFrame = window.requestAnimationFrame.bind(window)
let frameRequests = 0

window.requestAnimationFrame = (callback) => {
  frameRequests += 1

  return nativeFrame(callback)
}

const nextFrame = () => new Promise<void>((resolve) => nativeFrame(() => resolve()))

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const bars = () => [...document.querySelectorAll<HTMLElement>('.track-meter-strip div.bg-meter-well')].map((well) => {
  const bar = well.firstElementChild

  if (!(bar instanceof HTMLElement)) throw new Error('A meter well has no bar.')

  return { well, bar }
})

// A held tone: every bar sits near its own level and wobbles by about 0.04 of a pixel. A bar that swings (below) writes once per
// pixel it travels, so no budget under 200 a second can hold for it; this one is the budget for bars that are not travelling.
const held = (index: number, t: number) => 0.2 + 0.5 * ((index * 0.37) % 1) + 0.0005 * Math.sin(t * 40 + index)

// Music-like motion: each bar swings over most of its well a few times a second.
const moving = (index: number, t: number) => 0.5 + 0.4 * Math.sin(t * 2 * Math.PI * (1 + (index % 3)) + index)

const emit = (level: (index: number, t: number) => number, t: number) => {
  const batch = new Map<string, Levels>()

  trackIds.forEach((id, index) => {
    const value = level(index, t)

    batch.set(id, { left: value, right: Math.max(0, value - 0.05) })
  })
  emitBatch(batch, { left: level(99, t), right: level(98, t) })
}

const lastLevel = (level: (index: number, t: number) => number, t: number) => [
  ...trackIds.flatMap((_, index) => [level(index, t), Math.max(0, level(index, t) - 0.05)]),
  level(99, t),
  level(98, t),
]

const play = async (level: (index: number, t: number) => number) => {
  const host = document.body
  let mutations = 0
  const observer = new MutationObserver((records) => { mutations += records.length })

  observer.observe(host, { attributes: true, childList: true, subtree: true, characterData: true })

  const startedAt = performance.now()
  let lastEmittedS = 0

  // A timer rather than a frame: the host delivers on its own clock, faster than the display.
  for (let next = startedAt; performance.now() - startedAt < playMs; next += batchIntervalMs) {
    lastEmittedS = (performance.now() - startedAt) / 1000
    emit(level, lastEmittedS)
    await sleep(Math.max(0, next + batchIntervalMs - performance.now()))
  }

  await nextFrame()
  await nextFrame()
  observer.takeRecords()
  observer.disconnect()

  const final = lastLevel(level, lastEmittedS)

  return { perSecond: mutations / (playMs / 1000), final }
}

const paintedHeights = () => bars().map(({ well, bar }) => ({ well: well.getBoundingClientRect().height, bar: bar.getBoundingClientRect().height }))

const paintedMatches = (levels: number[]) => {
  const heights = paintedHeights()

  return heights.length === levels.length && heights.every(({ well, bar }, index) => {
    const level = levels[index] ?? 0
    // Tracks hide a level under the silence floor; the master does not.
    const shown = index < levels.length - 2 && level <= 0.005 ? 0 : level

    return Math.abs(bar - shown * well) <= heightToleranceCssPx
  })
}

const settle = async () => {
  await nextFrame()
  await nextFrame()
  await nextFrame()
}

// Frames the page requests while `act` runs and the page then settles.
const framesRequestedBy = async (act: () => void) => {
  await settle()

  const before = frameRequests

  act()
  await settle()

  return frameRequests - before
}

const run = async () => {
  const heldRun = await play(held)

  await settle()

  const heldPainted = paintedMatches(heldRun.final)

  const movingRun = await play(moving)

  await settle()

  const movingPainted = paintedMatches(movingRun.final)

  // Pause: the host reports silence once, and the bars must follow it down.
  emit(() => 0, 0)
  await settle()

  const zeroed = paintedHeights().every(({ bar }) => bar <= 0.5)

  // Frame requests: a meter asks for a frame when a report moved a level, and for nothing else.
  const idleRequests = await framesRequestedBy(() => {})
  const changedBatchRequests = await framesRequestedBy(() => emit(held, 0.5))
  const repeatedBatchRequests = await framesRequestedBy(() => { for (let batch = 0; batch < 5; batch++) emit(held, 0.5) })
  const burstRequests = await framesRequestedBy(() => { for (let batch = 0; batch < 5; batch++) emit(moving, batch) })
  const idleAfterRequests = await framesRequestedBy(() => {})

  // Leave levels on the bars for the screenshot.
  emit(moving, 1)
  await settle()

  Reflect.set(window, '__browserFixtureData', {
    barCount: bars().length,
    wellCssPx: bars()[0]?.well.getBoundingClientRect().height,
    devicePixelRatio,
    batchesPerSecond: Math.round(1000 / batchIntervalMs),
    held: { mutationsPerSecond: heldRun.perSecond },
    moving: { mutationsPerSecond: movingRun.perSecond },
    frameRequests: { idleRequests, changedBatchRequests, repeatedBatchRequests, burstRequests, idleAfterRequests },
  })

  Reflect.set(window, '__browserFixtureResults', {
    // 30 tracks and the master, two bars each.
    'every row has two bars': bars().length === 62,
    'held tone writes under 200 mutations a second': heldRun.perSecond < 200,
    // A bar never writes more than once per frame: 62 bars at 60 Hz is the ceiling, and the old code wrote on every batch.
    'moving signal writes at most one mutation per bar per frame': movingRun.perSecond <= 62 * 60,
    'held bars are painted at their last level': heldPainted,
    'moving bars are painted at their last level': movingPainted,
    'bars return to zero on pause': zeroed,
    'no frame is requested while no report arrives': idleRequests === 0 && idleAfterRequests === 0,
    'a batch that moves a level requests one frame': changedBatchRequests === 1,
    'batches that repeat the levels request no frame': repeatedBatchRequests === 0,
    'a burst of batches before one frame requests one frame': burstRequests === 1,
  })
}

run().catch((error) => { Reflect.set(window, '__browserFixtureError', String(error)) })
