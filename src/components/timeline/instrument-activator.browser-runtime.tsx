// Page side of the instrument activator E2E (driver: instrument-activator.browser.test.ts).
//
// The real Timeline mounts over a local project with an instrument track whose Synth comes from the "Pluck Arp" preset. The Synth's On/Off
// button is clicked, Ctrl+Z and Ctrl+Shift+Z are pressed as a person presses them, and the Timeline is mounted again over the same project to stand in for a reload.
//
// How it could fail, and the scenario that catches each
// - an instrument has no activator                       -> the-synth-has-an-activator
// - the click does not turn the instrument off           -> clicking-turns-the-synth-off
// - the off state is not stored with the project         -> the-off-state-is-stored, the-off-state-survives-a-reload
// - undo or redo does not follow the click               -> undo-turns-the-synth-on, redo-turns-the-synth-off
import '~/index.css'
import { render } from '@solidjs/web'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/solid-router'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { ColorModeProvider } from '@kobalte/core/color-mode'
import { normalizeTrackInstrumentParams, type MidiNote } from '@daw-browser/shared'
import Timeline from '~/components/Timeline'
import { AppPreferencesProvider } from '~/context/app-preferences'
import { MidiAccessProvider } from '~/context/midi-access'
import { createLocalProject } from '~/lib/local-project-db'
import { listLocalEffects } from '~/lib/local-effects'
import { defaultAppPreferences } from '~/lib/preferences/app-preferences'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// The fixture waits for the page to settle; the product code under test never polls.
const eventually = async (check: () => boolean) => {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return true
    await sleep(25)
  }

  return false
}

const notes: MidiNote[] = [{ id: 'c', beat: 0, length: 2, pitch: 60, velocity: 1 }]
const results: Record<string, boolean> = {}

const nameButton = (name: string) => [...document.querySelectorAll<HTMLElement>('[data-track-name]')].find((candidate) => candidate.textContent === name)

const rowText = (text: string) => [...document.querySelectorAll<HTMLElement>('button')].find((button) => button.textContent?.trim().startsWith(text))
const titles = () => [...document.querySelectorAll('.effect-shell [data-effect-shell-header] > div > span:first-child')].map((title) => title.textContent ?? '').join('|')

HTMLElement.prototype.setPointerCapture = () => undefined

const press = (init: KeyboardEventInit) => document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, composed: true, ...init }))

// A history entry lands after the device does, so a key pressed too early finds nothing to undo or redo and is pressed again.
const pressUntil = (init: KeyboardEventInit, check: () => boolean) => eventually(() => {
  press(init)

  return check()
})

const main = async () => {
  const project = await createLocalProject(`Instrument preset history ${crypto.randomUUID()}`)
  const repository = createLocalTimelineRepository(project.id)
  const keys = await repository.createTrack({ name: 'Keys', kind: 'instrument' })
  await repository.createClip({ trackId: keys.id, startSec: 0, duration: 1, name: 'Keys clip', midi: { wave: 'sine', notes } })

  history.replaceState(null, '', `?timeline&projectId=${project.id}`)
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

  const mount = () => render(() => <RouterProvider router={createRouter({ routeTree: route, history: createMemoryHistory({ initialEntries: ['/'] }) })} />, document.body)
  let dispose = mount()
  await eventually(() => nameButton('Keys') !== undefined)
  await eventually(() => document.querySelector('[data-project-loading]') === null)
  nameButton('Keys')?.click()
  await eventually(() => [...document.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Effects'))
  ;[...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Effects')?.click()
  rowText('MIDI Instruments')?.click()
  await eventually(() => rowText('Pluck Arp') !== undefined)
  rowText('Pluck Arp')?.click()
  await eventually(() => titles() === 'Arpeggiator|Synth|Delay|Reverb')
  await sleep(1000)
  const synthToggle = () => document.querySelector<HTMLButtonElement>('button[aria-label$="Synth"]')
  results['the-synth-has-an-activator'] = synthToggle()?.getAttribute('aria-label') === 'Disable Synth' && synthToggle()?.getAttribute('aria-pressed') === 'true'

  synthToggle()?.click()
  results['clicking-turns-the-synth-off'] = await eventually(() => synthToggle()?.getAttribute('aria-label') === 'Enable Synth')
  const storedEnabled = async () => (await listLocalEffects(project.id)).flatMap((row) => row.effect === 'instrument' ? [normalizeTrackInstrumentParams(row.params)?.enabled] : [])
  results['the-off-state-is-stored'] = (await sleep(800), (await storedEnabled()).includes(false))

  results['the-off-state-survives-a-reload'] = await (async () => {
    await sleep(1000)
    dispose()
    document.body.replaceChildren()
    dispose = mount()
    await eventually(() => nameButton('Keys') !== undefined)
    nameButton('Keys')?.click()
    await eventually(() => [...document.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Effects'))
    ;[...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Effects')?.click()

    return eventually(() => synthToggle()?.getAttribute('aria-label') === 'Enable Synth')
  })()

  results['undo-turns-the-synth-on'] = await pressUntil({ key: 'z', code: 'KeyZ', ctrlKey: true }, () => synthToggle()?.getAttribute('aria-label') === 'Disable Synth')
  await sleep(500)
  results['redo-turns-the-synth-off'] = await pressUntil({ key: 'z', code: 'KeyZ', ctrlKey: true, shiftKey: true }, () => synthToggle()?.getAttribute('aria-label') === 'Enable Synth')

  Object.defineProperty(window, '__browserFixtureResults', { value: results })
}

main().catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
