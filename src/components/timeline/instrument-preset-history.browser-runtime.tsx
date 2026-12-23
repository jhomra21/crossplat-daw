// Page side of the instrument preset history E2E (driver: instrument-preset-history.browser.test.ts).
//
// The real Timeline mounts over a local project with an empty instrument track. "Pluck Arp" is loaded by a double-click in the browser's
// Instrument Presets folder, and undo and redo are the Ctrl+Z and Ctrl+Shift+Z a person presses.
//
// How it could fail, and the scenario that catches each
// - the preset loads as more than one history step   -> one-undo-clears-the-whole-preset
// - redo restores a different chain or order         -> redo-restores-the-same-chain
// - a second undo removes something that was not the preset -> second-undo-changes-nothing
import '~/index.css'
import { render } from '@solidjs/web'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/solid-router'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { ColorModeProvider } from '@kobalte/core/color-mode'
import type { MidiNote } from '@daw-browser/shared'
import Timeline from '~/components/Timeline'
import { AppPreferencesProvider } from '~/context/app-preferences'
import { MidiAccessProvider } from '~/context/midi-access'
import { createLocalProject } from '~/lib/local-project-db'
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

  render(() => <RouterProvider router={createRouter({ routeTree: route, history: createMemoryHistory({ initialEntries: ['/'] }) })} />, document.body)
  await eventually(() => nameButton('Keys') !== undefined)
  await eventually(() => document.querySelector('[data-project-loading]') === null)
  nameButton('Keys')?.click()
  await eventually(() => [...document.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Effects'))
  ;[...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Effects')?.click()
  const before = titles()
  rowText('MIDI Instruments')?.click()
  await eventually(() => rowText('Pluck Arp') !== undefined)
  rowText('Pluck Arp')?.click()
  const chain = 'Arpeggiator|Synth|Delay|Reverb'
  results['the-preset-loads-arpeggiator-synth-delay-reverb'] = await eventually(() => titles() === chain)

  await sleep(500)
  results['one-undo-clears-the-whole-preset'] = await pressUntil({ key: 'z', code: 'KeyZ', ctrlKey: true }, () => titles() === before)
  await sleep(500)
  press({ key: 'z', code: 'KeyZ', ctrlKey: true })
  await sleep(500)
  results['second-undo-changes-nothing'] = titles() === before
  results['redo-restores-the-same-chain'] = await pressUntil({ key: 'z', code: 'KeyZ', ctrlKey: true, shiftKey: true }, () => titles() === chain)
  await sleep(1500)
  await sleep(500)
  results['redo-keeps-the-chain-once-settled'] = titles() === chain

  Object.defineProperty(window, '__browserFixtureResults', { value: results })
}

main().catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
