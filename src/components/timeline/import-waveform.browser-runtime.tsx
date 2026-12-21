// Page side of the import waveform check (driver: import-waveform.browser.test.ts).
//
// The real Timeline mounts over an empty local project and a real wav, mp3 and flac are dropped through the window drop handler the
// UI uses, once onto a lane and once below the lanes (which creates a track).
//
// How the contract could fail, and the scenario that catches each
// - A freshly imported clip keeps a flat centre line instead of its waveform -> <route>:<format>-waveform-appears
import '~/index.css'
import { render } from '@solidjs/web'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/solid-router'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { ColorModeProvider } from '@kobalte/core/color-mode'
import Timeline from '~/components/Timeline'
import { AppPreferencesProvider } from '~/context/app-preferences'
import { MidiAccessProvider } from '~/context/midi-access'
import { defaultAppPreferences } from '~/lib/preferences/app-preferences'
import { createLocalProject } from '~/lib/local-project-db'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import flac from '~/lib/media/fixtures/tone-440-1s.flac?inline'
import mp3 from '~/lib/media/fixtures/tone-440-1s.mp3?inline'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const eventually = async (check: () => boolean, attempts = 160) => {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (check()) return true
    await sleep(25)
  }

  return false
}

const results: Record<string, boolean> = {}
const data: Record<string, number> = {}

const wav = () => {
  const rate = 44_100
  const frames = rate
  const view = new DataView(new ArrayBuffer(44 + frames * 2))
  const text = (offset: number, value: string) => [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)))
  text(0, 'RIFF'); view.setUint32(4, 36 + frames * 2, true); text(8, 'WAVE'); text(12, 'fmt ')
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true)
  view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, frames * 2, true)

  for (let frame = 0; frame < frames; frame += 1) view.setInt16(44 + frame * 2, Math.sin((2 * Math.PI * 440 * frame) / rate) * 0.8 * 32767, true)

  return new File([view.buffer], 'tone.wav', { type: 'audio/wav' })
}

const fetched = async (url: string, name: string, type: string) => new File([await (await fetch(url)).arrayBuffer()], name, { type })

const formats = async () => [
  { id: 'wav', file: wav() },
  { id: 'mp3', file: await fetched(mp3, 'tone.mp3', 'audio/mpeg') },
  { id: 'flac', file: await fetched(flac, 'tone.flac', 'audio/flac') },
]

const clips = () => [...document.querySelectorAll<HTMLElement>('[data-timeline-clip-id]')]

// Share of the clip canvas rows that are painted across most of their width: a flat centre line fills a few rows, a waveform a band.
const waveformRows = (clipId: string) => {
  const canvas = document.querySelector<HTMLCanvasElement>('[data-timeline-clip-id="' + clipId + '"] canvas')
  const context = canvas?.getContext('2d')

  if (!canvas || !context) return 0
  const { data: pixels, width, height } = context.getImageData(0, 0, canvas.width, canvas.height)
  let rows = 0

  for (let y = 0; y < height; y++) {
    let painted = 0

    for (let x = 0; x < width; x++) if (pixels[(y * width + x) * 4 + 3] !== 0) painted += 1

    if (painted > width / 2) rows += 1
  }

  return rows / height
}

const drop = (file: File, target: { x: number; y: number }) => {
  const transfer = new DataTransfer()
  transfer.items.add(file)
  window.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, clientX: target.x, clientY: target.y, cancelable: true, bubbles: true }))
}

const main = async () => {
  const project = await createLocalProject('Import waveform ' + crypto.randomUUID())
  const repository = createLocalTimelineRepository(project.id)
  // One empty lane per format, so an on-track drop never lands behind a previous clip.

  for (const name of ['Track 1', 'Track 2', 'Track 3']) await repository.createTrack({ name, kind: 'audio' })

  history.replaceState(null, '', '?timeline&projectId=' + project.id)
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
  const firstLane = () => document.querySelector<HTMLElement>('[data-timeline-track-lane]')
  await eventually(() => firstLane() !== null)
  await sleep(500)

  for (const [index, { id, file }] of (await formats()).entries()) {
    for (const where of ['on-track', 'below-tracks'] as const) {
      const before = clips().length
      const lanes = [...document.querySelectorAll<HTMLElement>('[data-timeline-track-lane]')]
      const lane = (where === 'on-track' ? lanes[index] : lanes[lanes.length - 1])?.getBoundingClientRect()

      if (!lane) { results[where + ':' + id + '-waveform-appears'] = false; continue }

      drop(file, { x: lane.left + 200, y: where === 'on-track' ? lane.top + lane.height / 2 : lane.bottom + 30 })
      await eventually(() => clips().length > before)
      const clip = clips().find((candidate) => !seen.has(candidate.dataset.timelineClipId ?? ''))
      const clipId = clip?.dataset.timelineClipId ?? ''
      seen.add(clipId)
      // The waveform is allowed a moment to compute; a flat line that never fills in is the defect.
      await eventually(() => waveformRows(clipId) > 0.3, 200)
      const rows = waveformRows(clipId)
      data[where + ':' + id] = rows
      results[where + ':' + id + '-waveform-appears'] = rows > 0.3
    }
  }

  Object.defineProperty(window, '__browserFixtureData', { value: data })
  Object.defineProperty(window, '__browserFixtureResults', { value: results })
}

const seen = new Set<string>()

main().catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
