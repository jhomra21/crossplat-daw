// Page side of the retained waveform budget check (driver: waveform-retained-budget.browser.test.ts). The real Timeline plays a
// local project of 30 audio clips on one shared 120 s source with Follow on, and reports the waveform counters and gauges the
// product publishes for the benchmark harness.
import '~/index.css'
import { render } from '@solidjs/web'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/solid-router'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { ColorModeProvider } from '@kobalte/core/color-mode'
import Timeline from '~/components/Timeline'
import { clipPaintedShare } from '~/test-support/clip-canvas-pixels'
import { AppPreferencesProvider } from '~/context/app-preferences'
import { MidiAccessProvider } from '~/context/midi-access'
import { defaultAppPreferences } from '~/lib/preferences/app-preferences'
import { createLocalAsset } from '~/lib/local-assets'
import { createLocalProject } from '~/lib/local-project-db'
import { saveTimelineScale } from '~/lib/timeline-storage'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const sampleRate = 48_000
const assetSec = 120
const clipCount = 30
const pixelsPerSec = 300

const silentWav = () => {
  const frames = sampleRate * assetSec
  const bytes = new DataView(new ArrayBuffer(44 + frames * 2))
  const text = (offset: number, value: string) => [...value].forEach((character, index) => bytes.setUint8(offset + index, character.charCodeAt(0)))

  text(0, 'RIFF'); bytes.setUint32(4, 36 + frames * 2, true); text(8, 'WAVEfmt ')
  bytes.setUint32(16, 16, true); bytes.setUint16(20, 1, true); bytes.setUint16(22, 1, true)
  bytes.setUint32(24, sampleRate, true); bytes.setUint32(28, sampleRate * 2, true); bytes.setUint16(32, 2, true); bytes.setUint16(34, 16, true)
  text(36, 'data'); bytes.setUint32(40, frames * 2, true)

  return new File([bytes.buffer], 'silence.wav', { type: 'audio/wav' })
}

const counters = new Map<string, number>()
const gauges = new Map<string, number>()

Object.assign(globalThis, {
  __dawPerformanceBenchmark: {
    increment: (owner: string, amount = 1) => { counters.set(owner, (counters.get(owner) ?? 0) + amount) },
    duration: () => {},
    gauge: (owner: string, value: number) => { gauges.set(owner, value) },
    mark: () => {},
    phase: () => {},
  },
})

// The second at the left edge of the view, read from the playhead handle.
const visibleStartSec = () => {
  const viewport = document.querySelector('[data-timeline-scroll-viewport="1"]')
  const handle = document.querySelector('[aria-label="Playhead position"]')

  if (!viewport || !handle) return 0

  return Number(handle.getAttribute('aria-valuenow') ?? 0) - (handle.getBoundingClientRect().left - viewport.getBoundingClientRect().left) / pixelsPerSec
}

const runFixture = async () => {
  const project = await createLocalProject(`Retained waveform ${crypto.randomUUID()}`)
  const projectId = project.id
  const repository = createLocalTimelineRepository(projectId)
  const asset = await createLocalAsset({ projectId, file: silentWav(), metadata: { sourceKind: 'upload', durationSec: assetSec, sampleRate, channelCount: 1 } })

  for (let index = 0; index < clipCount; index += 1) {
    const track = await repository.createTrack({ id: `track-${index}`, name: `Audio ${index}`, kind: 'audio' })

    await repository.createClip({
      id: `clip-${index}`, trackId: track.id, startSec: 0, duration: assetSec,
      sourceKind: 'upload', sourceAssetKey: asset.id, sourceDurationSec: assetSec, sourceSampleRate: sampleRate, sourceChannelCount: 1,
    })
  }

  saveTimelineScale(projectId, pixelsPerSec)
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

  await sleep(500)
  Object.defineProperty(window, '__retainedWaveform', {
    value: {
      counters: () => Object.fromEntries(counters),
      gauges: () => Object.fromEntries(gauges),
      playhead: () => Number(document.querySelector('[aria-label="Playhead position"]')?.getAttribute('aria-valuenow') ?? 0),
      mountedClips: () => document.querySelectorAll('[data-timeline-clip-id]').length,
      visibleStartSec,
      scrollToY: (top: number) => {
        const viewport = document.querySelector('[data-timeline-scroll-viewport="1"]')

        if (viewport instanceof HTMLElement) viewport.scrollTop = top
      },
      // Which clips can be seen, so not those under the header or the bottom panel, and which of them have paint on the shared canvas.
      paintedClips: () => {
        return [...document.querySelectorAll('[data-timeline-clip-id]')].map((clip) => {
          const box = clip.getBoundingClientRect()
          const onScreen = [box.top + 2, box.bottom - 2].some((y) => document.elementFromPoint(box.left + 200, y)?.closest('[data-timeline-clip-id]') === clip)

          return { onScreen, drawn: onScreen && clipPaintedShare(clip.getAttribute('data-timeline-clip-id') ?? '') > 0 }
        })
      },
      // How much taller than the viewport the clip canvas is, in pixels.
      canvasOverscanPx: () => {
        const heightOf = (selector: string) => document.querySelector(selector)?.getBoundingClientRect().height ?? 0

        return heightOf('canvas[data-clip-canvas]') - heightOf('[data-timeline-scroll-viewport="1"]')
      },
      scrollStepTowardSec: (sec: number) => {
        const viewport = document.querySelector('[data-timeline-scroll-viewport="1"]')

        if (viewport instanceof HTMLElement) viewport.scrollLeft += (sec - visibleStartSec()) * pixelsPerSec
      },
    },
  })
  Object.defineProperty(window, '__browserFixtureReady', { value: true })
}

runFixture().catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
