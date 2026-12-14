// Page side of the playhead churn check (driver: playhead-churn.browser.test.ts). The real Timeline plays a local project of one 8 s
// clip zoomed in. The transport and panels models must not be rebuilt by the playhead, and Follow must still turn the page
// when the playhead reaches the right edge of the view.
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
import { saveTimelineScale } from '~/lib/timeline-storage'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const sampleRate = 8000
const assetSec = 8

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

// The counters the product reports for the benchmark harness: how often each derived props model was evaluated.
const counters = new Map<string, number>()

Object.assign(globalThis, {
  __dawPerformanceBenchmark: {
    increment: (owner: string, amount = 1) => { counters.set(owner, (counters.get(owner) ?? 0) + amount) },
    duration: () => {},
    gauge: () => {},
    mark: () => {},
    phase: () => {},
  },
})

const runFixture = async () => {
  const project = await createLocalProject(`Playhead churn ${crypto.randomUUID()}`)
  const projectId = project.id
  const repository = createLocalTimelineRepository(projectId)
  const audio = await repository.createTrack({ id: 'audio', name: 'Audio', kind: 'audio' })
  const asset = await createLocalAsset({ projectId, file: silentWav(), metadata: { sourceKind: 'upload', durationSec: assetSec, sampleRate, channelCount: 1 } })

  await repository.createClip({
    id: 'long', trackId: audio.id, startSec: 0, duration: assetSec,
    sourceKind: 'upload', sourceAssetKey: asset.id, sourceDurationSec: assetSec, sourceSampleRate: sampleRate, sourceChannelCount: 1,
  })

  // 300 px a second: the first view holds under 3 s, so the playhead leaves it within the 5 s of play.
  saveTimelineScale(projectId, 300)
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

  while (document.querySelector('[data-timeline-clip-id="long"]') === null) await sleep(25)

  // Let the mount settle before the driver reads the counters.
  await sleep(500)
  Object.defineProperty(window, '__playheadChurn', {
    value: {
      counters: () => Object.fromEntries(counters),
      playhead: () => Number(document.querySelector('[aria-label="Playhead position"]')?.getAttribute('aria-valuenow') ?? 0),
      // Left edge of the playhead handle within the ruler, or null while it is out of the view.
      handleLeft: () => document.querySelector('[aria-label="Playhead position"]')?.getBoundingClientRect().left ?? null,
      rulerRight: () => document.querySelector('[aria-label="Playhead position"]')?.parentElement?.getBoundingClientRect().right ?? null,
    },
  })
  Object.defineProperty(window, '__browserFixtureReady', { value: true })
}

runFixture().catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
