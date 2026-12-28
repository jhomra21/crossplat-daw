// Page side of the import-then-play E2E (drivers: import-play-mp3.browser.test.ts and import-play-wav.browser.test.ts). The real Timeline
// over a new local project with one audio track: the file goes through the hidden audio input File > Import Audio Files uses, then Play.
import '~/index.css'
import { render } from '@solidjs/web'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/solid-router'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { ColorModeProvider } from '@kobalte/core/color-mode'
import Timeline from '~/components/Timeline'
import { AppPreferencesProvider } from '~/context/app-preferences'
import { MidiAccessProvider } from '~/context/midi-access'
import { createLocalProject } from '~/lib/local-project-db'
import { defaultAppPreferences } from '~/lib/preferences/app-preferences'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const playhead = () => Number(document.querySelector('[aria-label="Playhead position"]')?.getAttribute('aria-valuenow') ?? 0)

const until = async (condition: () => boolean, attempts: number) => {
  for (let attempt = 0; attempt < attempts && !condition(); attempt += 1) await sleep(50)

  return condition()
}

export const importThenPlay = async (file: File) => {
  const engineErrors: string[] = []
  const reportError = console.error.bind(console)

  console.error = (...args: unknown[]) => {
    engineErrors.push(args.map((arg) => arg instanceof Error ? String(arg.stack) : String(arg)).join(' '))
    reportError(...args)
  }

  const project = await createLocalProject('Import then play')
  await createLocalTimelineRepository(project.id).createTrack({ name: 'Audio', kind: 'audio' })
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
  await until(() => document.querySelector('[data-track-name]') !== null, 200)

  const input = document.querySelector<HTMLInputElement>('input[type="file"][accept="audio/*,.mid,.midi"]')
  const transfer = new DataTransfer()
  transfer.items.add(file)

  if (input) {
    input.files = transfer.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }

  const imported = await until(() => document.querySelector('[data-timeline-clip-id]') !== null, 200)

  document.querySelector<HTMLElement>('button[aria-label="Play"]')?.click()
  const advanced = await until(() => playhead() > 0.5 || document.body.innerText.includes('Playback stopped'), 200)

  Object.assign(window, {
    __browserFixtureData: { playhead: playhead(), engineErrors },
    __browserFixtureResults: {
      'the file is imported as a clip': imported,
      'the transport plays and the playhead advances': advanced && playhead() > 0.5 && document.querySelector('button[aria-label="Pause"]') !== null,
      'no playback stopped toast': !document.body.innerText.includes('Playback stopped'),
      'the engine logs no error': engineErrors.length === 0,
    },
  })
}
