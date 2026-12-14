// Page side of the Follow page-turn check (driver: follow-page-turns.browser.test.ts). The real Timeline plays three audible clips
// zoomed in, and the scenarios below run inside the page so the driver adds no round trips to what they sample. The product code
// under test never polls; only this fixture samples.
import '~/index.css'
import { render } from '@solidjs/web'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/solid-router'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { ColorModeProvider } from '@kobalte/core/color-mode'
import Timeline from '~/components/Timeline'
import { AppPreferencesProvider } from '~/context/app-preferences'
import { MidiAccessProvider } from '~/context/midi-access'
import { defaultAppPreferences } from '~/lib/preferences/app-preferences'
import { createLocalAsset } from '~/lib/local-assets'
import { createLocalProject } from '~/lib/local-project-db'
import { saveLocalProjectState } from '~/lib/local-project-state'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const sampleRate = 8000
const assetSec = 30
const clipCount = 3
const sampleEveryMs = 50

const sineWav = () => {
  const frames = sampleRate * assetSec
  const bytes = new DataView(new ArrayBuffer(44 + frames * 2))
  const text = (offset: number, value: string) => [...value].forEach((character, index) => bytes.setUint8(offset + index, character.charCodeAt(0)))

  text(0, 'RIFF'); bytes.setUint32(4, 36 + frames * 2, true); text(8, 'WAVEfmt ')
  bytes.setUint32(16, 16, true); bytes.setUint16(20, 1, true); bytes.setUint16(22, 1, true)
  bytes.setUint32(24, sampleRate, true); bytes.setUint32(28, sampleRate * 2, true); bytes.setUint16(32, 2, true); bytes.setUint16(34, 16, true)
  text(36, 'data'); bytes.setUint32(40, frames * 2, true)

  for (let frame = 0; frame < frames; frame++) bytes.setInt16(44 + frame * 2, Math.round(Math.sin(frame * 2 * Math.PI * 440 / sampleRate) * 0.8 * 32767), true)

  return new File([bytes.buffer], 'sine.wav', { type: 'audio/wav' })
}

const counters = new Map<string, number>()
let canvasesAdded = 0

Object.assign(globalThis, {
  __dawPerformanceBenchmark: {
    increment: (owner: string, amount = 1) => { counters.set(owner, (counters.get(owner) ?? 0) + amount) },
    duration: () => {},
    gauge: () => {},
    mark: () => {},
    phase: () => {},
  },
})

const count = (owner: string) => counters.get(owner) ?? 0
const press = (selector: string) => document.querySelector<HTMLElement>(selector)?.click()
const followButton = () => document.querySelector<HTMLElement>('button[aria-label="Follow"]')
const followOn = () => followButton()?.getAttribute('aria-pressed') === 'true'
const toggleFollow = () => followButton()?.click()
const handle = () => document.querySelector('[aria-label="Playhead position"]')

// Where the playhead handle sits across the ruler (0 = left edge, 1 = right edge), or null while it is out of the view.
const handleFraction = () => {
  const element = handle()
  const ruler = element?.parentElement?.getBoundingClientRect()

  if (!element || !ruler) return null
  const box = element.getBoundingClientRect()

  return (box.left + box.width / 2 - ruler.left) / ruler.width
}

const inView = () => {
  const fraction = handleFraction()

  return fraction !== null && fraction >= 0 && fraction <= 1
}

const playheadSec = () => Number(handle()?.getAttribute('aria-valuenow') ?? 0)

// Share of each visible waveform canvas that holds paint. The clips are a loud sine, so a drawn waveform fills most of the lane.
const paintedFractions = () => [...document.querySelectorAll<HTMLCanvasElement>('[data-timeline-clip-id] canvas')].map((canvas) => {
  const context = canvas.getContext('2d')

  if (!context || canvas.width === 0) return 0
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
  let painted = 0

  for (let index = 3; index < pixels.length; index += 4) if ((pixels[index] ?? 0) > 0) painted++

  return painted / (canvas.width * canvas.height)
})

// Samples while `ms` elapse; `onSample` sees every sample, and the result is how many samples saw the playhead out of the view.
const watch = async (ms: number, onSample: () => void = () => {}) => {
  let outOfView = 0
  const until = performance.now() + ms

  while (performance.now() < until) {
    if (!inView()) outOfView++
    onSample()
    await sleep(sampleEveryMs)
  }

  return outOfView
}

const wheelZoom = (deltaY: number) => {
  const viewport = document.querySelector('[data-timeline-scroll-viewport]')
  const box = viewport?.getBoundingClientRect()

  if (!viewport || !box) return
  viewport.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY, clientX: box.left + box.width / 2, clientY: box.top + 40, bubbles: true, cancelable: true }))
}

const scenarios = async () => {
  const results: Record<string, boolean> = {}
  const measured: Record<string, number | number[]> = {}
  const turns = () => count('timeline.follow-page-turns')

  new MutationObserver((records) => {
    for (const record of records) for (const node of record.addedNodes) if (node instanceof Element) canvasesAdded += (node instanceof HTMLCanvasElement ? 1 : 0) + node.querySelectorAll('canvas').length
  }).observe(document.body, { childList: true, subtree: true })

  results['follow-is-on-by-default'] = followOn()



  // Paused: Follow only turns the page while the transport plays.
  const pausedTurns = turns()
  await sleep(1500)
  results['no-page-turn-while-paused'] = turns() === pausedTurns

  // Playing with Follow: the playhead never stays out of the view, a turn lands it near the left edge, and each turn leaves painted waveforms.
  press('button[aria-label="Play"]')

  while (playheadSec() === 0) await sleep(sampleEveryMs)
  const before = { turns: turns(), requests: count('waveform.requests'), rasters: count('waveform.raster-calls'), resizes: count('waveform.canvas-resizes'), canvases: canvasesAdded }
  const landings: number[] = []
  const blankAfterTurn: number[] = []
  let seenTurns = turns()
  let lastTurnAt = 0

  const trace: Array<[number, number | null]> = []

  const outDuringPlay = await watch(8000, () => {
    if (trace.length < 40) trace.push([Number(playheadSec().toFixed(2)), handleFraction() === null ? null : Number(handleFraction()?.toFixed(3))])

    if (turns() !== seenTurns) {
      seenTurns = turns()
      lastTurnAt = performance.now()
      landings.push(handleFraction() ?? -1)
    }

    if (lastTurnAt > 0 && performance.now() - lastTurnAt > 700) {
      lastTurnAt = 0
      blankAfterTurn.push(Math.min(...paintedFractions()))
    }
  })

  const played = { turns: turns() - before.turns, requests: count('waveform.requests') - before.requests, rasters: count('waveform.raster-calls') - before.rasters, resizes: count('waveform.canvas-resizes') - before.resizes, canvases: canvasesAdded - before.canvases }
  Object.assign(measured, { ...played, outOfViewSamples: outDuringPlay, landings, blankAfterTurn, trace, playheadSecAfterPlay: playheadSec(), clipPx: document.querySelector('[data-timeline-clip-id="clip-0"]')?.getBoundingClientRect().width, viewportW: window.innerWidth, rulerWidthPx: handle()?.parentElement?.getBoundingClientRect().width ?? 0 })
  results['the-page-turns-at-least-three-times'] = played.turns >= 3
  results['the-playhead-stays-in-the-view'] = outDuringPlay <= 3
  results['a-turn-lands-the-playhead-near-the-left-edge'] = landings.length > 0 && landings.every((fraction) => fraction >= 0 && fraction <= 0.3)
  results['waveforms-are-painted-after-every-turn'] = blankAfterTurn.length > 0 && blankAfterTurn.every((fraction) => fraction > 0.2)
  results['a-turn-creates-no-canvas'] = played.canvases === 0
  results['a-turn-requests-at-most-one-tile-set-per-clip'] = played.requests <= played.turns * clipCount * 2
  results['a-turn-rasters-each-clip-at-most-three-times'] = played.rasters <= (played.turns + 1) * clipCount * 3
  results['a-turn-resizes-each-clip-canvas-at-most-once'] = played.resizes <= (played.turns + 1) * clipCount

  // Zooming while it plays keeps the playhead in the view.
  wheelZoom(-240)
  await sleep(600)
  const zoomTurns = turns()
  const outAfterZoom = await watch(3000)
  Object.assign(measured, { turnsAfterZoom: turns() - zoomTurns, outOfViewAfterZoom: outAfterZoom })
  results['zooming-during-play-keeps-the-playhead-in-the-view'] = outAfterZoom <= 3

  // Follow off: the view stays where it is and the playhead runs away; Follow on again brings it back with a turn.
  wheelZoom(240)
  await sleep(600)
  toggleFollow()
  await sleep(300)
  const offTurns = turns()
  const secBeforeOff = playheadSec()
  const outWhileOff = await watch(7000)
  Object.assign(measured, { secBeforeOff, secAfterOff: playheadSec(), fractionAfterOff: handleFraction(), handleExists: !!handle(),  turnsWhileOff: turns() - offTurns, outOfViewWhileOff: outWhileOff })
  results['follow-off-turns-no-page'] = turns() === offTurns
  // The handle pins to the ruler's end once the playhead runs past the view.
  results['follow-off-lets-the-playhead-leave-the-view'] = (handleFraction() ?? 0) >= 0.98 && playheadSec() - secBeforeOff > 4
  toggleFollow()
  await sleep(800)
  results['follow-on-again-brings-the-playhead-back'] = turns() > offTurns && inView()

  // Pause: no more turns.
  press('button[aria-label="Pause"]')
  await sleep(400)
  const pausedAgain = turns()
  await sleep(1500)
  results['no-page-turn-after-pause'] = turns() === pausedAgain

  Object.assign(window, { __browserFixtureData: measured })
  Object.assign(window, { __browserFixtureResults: results })
}

const runFixture = async () => {
  const project = await createLocalProject(`Follow page turns ${crypto.randomUUID()}`)
  const projectId = project.id
  await saveLocalProjectState(projectId, 'timelineScale', 600)
  const repository = createLocalTimelineRepository(projectId)
  const asset = await createLocalAsset({ projectId, file: sineWav(), metadata: { sourceKind: 'upload', durationSec: assetSec, sampleRate, channelCount: 1 } })

  for (let index = 0; index < clipCount; index++) {
    const track = await repository.createTrack({ id: `audio-${index}`, name: `Audio ${index}`, kind: 'audio' })

    await repository.createClip({
      id: `clip-${index}`, trackId: track.id, startSec: 0, duration: assetSec,
      sourceKind: 'upload', sourceAssetKey: asset.id, sourceDurationSec: assetSec, sourceSampleRate: sampleRate, sourceChannelCount: 1,
    })
  }

  history.replaceState(null, '', `?timeline&projectId=${projectId}`)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['session'], null)

  const route = createRootRoute({
    component: () => <QueryClientProvider client={client}>
      <ColorModeProvider>
        <AppPreferencesProvider initialPreferences={defaultAppPreferences}>
          <MidiAccessProvider>
            <Timeline bootstrapIfEmpty={false} dashboardEnabled={false} dashboardView={() => null} setDashboardParam={() => {}} />
          </MidiAccessProvider>
        </AppPreferencesProvider>
      </ColorModeProvider>
    </QueryClientProvider>,
  })

  render(() => <RouterProvider router={createRouter({ routeTree: route, history: createMemoryHistory({ initialEntries: ['/'] }) })} />, document.body)

  while (document.querySelector('[data-timeline-clip-id="clip-0"]') === null) await sleep(25)
  await sleep(1500)
  await scenarios()
}

runFixture().catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
