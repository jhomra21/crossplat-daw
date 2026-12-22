// Page side of the effect On/Off and parameter undo E2E (driver: effect-undo.browser.test.ts).
//
// The real Timeline mounts over a fresh local project with one instrument track. A Gate and a Chorus are added the way a person adds
// them (double-click in the Effects browser); each is switched off and on and has a knob dragged; Undo and Redo are the Ctrl+Z and
// Ctrl+Shift+Z a person presses, and the Edit menu items.
//
// How it could fail, and the scenario that catches each
// - the On/Off switch records no step, so Undo removes the device        -> gate-off-undo-keeps-the-device-and-turns-it-back-on
// - a knob drag records no step, so Undo removes the device              -> gate-knob-undo-restores-the-value
// - the step restores the wrong value or the wrong device                -> chorus-*, the Gate threshold staying put while Chorus changes
// - one action records several steps or merges into its neighbour        -> undo-1 to undo-6, each one action
// - Redo does not reapply                                                -> *-redo-*
// - the Edit menu does not reach the same history                        -> edit-menu-*
import '~/index.css'
import { render } from '@solidjs/web'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/solid-router'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { ColorModeProvider } from '@kobalte/core/color-mode'
import { createDefaultSynthParams, type MidiNote } from '@daw-browser/shared'
import Timeline from '~/components/Timeline'
import { AppPreferencesProvider } from '~/context/app-preferences'
import { MidiAccessProvider } from '~/context/midi-access'
import { setLocalEffect } from '~/lib/local-effects'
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

// A dispatched pointerdown has no live pointer to capture.
HTMLElement.prototype.setPointerCapture = () => undefined

const nameButton = (name: string) => [...document.querySelectorAll<HTMLElement>('[data-track-name]')].find((candidate) => candidate.textContent === name)
const card = (kind: string) => document.querySelector<HTMLElement>(`[data-effect-kind="${kind}"]`)
const power = (kind: string) => card(kind)?.querySelector<HTMLElement>('button[aria-pressed]')
const isOn = (kind: string) => power(kind)?.getAttribute('aria-pressed') === 'true'
const firstKnob = (kind: string) => card(kind)?.querySelector<HTMLElement>('[role="slider"]')
const knobValue = (kind: string) => firstKnob(kind)?.getAttribute('aria-valuenow') ?? 'missing'
const present = () => ['gate', 'chorus'].filter((kind) => card(kind) !== null).join()
const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.startsWith(label))

const press = (init: KeyboardEventInit) => document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, composed: true, ...init }))
const pressUndo = () => press({ key: 'z', code: 'KeyZ', ctrlKey: true })
const pressRedo = () => press({ key: 'z', code: 'KeyZ', ctrlKey: true, shiftKey: true })

const pointer = (type: string, target: EventTarget, clientY: number) => target.dispatchEvent(new PointerEvent(type, {
  bubbles: true, cancelable: true, composed: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, isPrimary: true, pointerId: 1, pointerType: 'mouse', clientX: 100, clientY,
}))

// One release is one gesture: down, several moves, up.
const dragKnob = async (kind: string, distance: number) => {
  const knob = firstKnob(kind)

  if (!knob) return
  pointer('pointerdown', knob, 300)

  for (let step = 1; step <= 5; step++) {
    pointer('pointermove', window, 300 - (distance * step) / 5)
    await sleep(20)
  }

  pointer('pointerup', window, 300 - distance)
}

const activate = (item: HTMLElement | undefined) => {
  const init = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }

  item?.dispatchEvent(new PointerEvent('pointerdown', init))
  item?.dispatchEvent(new PointerEvent('pointerup', init))
  item?.click()
}

const editMenu = async (label: 'Undo' | 'Redo') => {
  const trigger = [...document.querySelectorAll<HTMLElement>('[role="menubar"] button, [role="menubar"] [role="menuitem"]')].find((candidate) => candidate.textContent === 'Edit')

  trigger?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }))
  await eventually(() => menuItem(label) !== undefined)
  activate(menuItem(label))
  await sleep(100)
  document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape', code: 'Escape' }))
  await sleep(100)
}

const snapshot = () => `present=${present()} gate=${isOn('gate') ? 'on' : 'off'}/${knobValue('gate')} chorus=${isOn('chorus') ? 'on' : 'off'}/${knobValue('chorus')}`

// The state is read once the step has landed, then again after a pause, so an extra step that lands late still fails.
// A failing name carries what the page showed, so the failure reads without a rerun.
const expectState = async (name: string, expected: string) => {
  await eventually(() => snapshot() === expected)
  await sleep(400)
  const actual = snapshot()

  results[actual === expected ? name : `${name} [expected ${expected}, saw ${actual}]`] = actual === expected
}

const buttonNamed = (label: string, inside: string) => [...document.querySelectorAll<HTMLElement>(`${inside} button`)].find((candidate) => candidate.textContent?.trim() === label)

const addFromBrowser = async (label: string, kind: string) => {
  const row = buttonNamed(label, '[data-timeline-left-browser]')

  // An effect row adds on click; its double-click adds nothing extra.
  row?.click()
  await eventually(() => card(kind) !== null)
  // The insert is recorded once it has saved.
  await sleep(600)
}

const toggle = async (kind: string) => {
  power(kind)?.click()
  await sleep(700)
}

const main = async () => {
  const project = await createLocalProject(`Effect undo ${crypto.randomUUID()}`)
  const repository = createLocalTimelineRepository(project.id)
  const keys = await repository.createTrack({ name: 'Track 1', kind: 'instrument' })
  await repository.createClip({ trackId: keys.id, startSec: 0, duration: 1, name: 'Clip', midi: { wave: 'sine', notes } })
  await setLocalEffect(project.id, keys.id, 'instrument', { kind: 'synth', instanceId: `synth:${keys.id}`, params: createDefaultSynthParams() })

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
  await eventually(() => nameButton('Track 1') !== undefined)
  await eventually(() => document.querySelector('[data-project-loading]') === null)
  nameButton('Track 1')?.click()
  const panelTab = () => [...document.querySelectorAll<HTMLElement>('button')].find((candidate) => candidate.textContent?.trim() === 'Effects' && !candidate.closest('[data-timeline-left-browser]'))

  await eventually(() => panelTab() !== undefined)
  panelTab()?.click()
  buttonNamed('Effects', '[data-timeline-left-browser]')?.click()
  await eventually(() => buttonNamed('Gate', '[data-timeline-left-browser]') !== undefined)

  await addFromBrowser('Gate', 'gate')
  await addFromBrowser('Chorus', 'chorus')
  results['both-devices-added'] = present() === 'gate,chorus'
  const gate0 = knobValue('gate')
  const chorus0 = knobValue('chorus')
  const base = `gate=on/${gate0} chorus=on/${chorus0}`

  // Gate: switch off, Undo turns it back on, Redo switches it off again.
  await toggle('gate')
  await expectState('gate-off', `present=gate,chorus gate=off/${gate0} chorus=on/${chorus0}`)
  pressUndo()
  await expectState('gate-off-undo-keeps-the-device-and-turns-it-back-on', `present=gate,chorus ${base}`)
  pressRedo()
  await expectState('gate-off-redo-switches-it-off', `present=gate,chorus gate=off/${gate0} chorus=on/${chorus0}`)
  pressUndo()
  await expectState('gate-on-again', `present=gate,chorus ${base}`)

  // Gate threshold: one drag is one step.
  await dragKnob('gate', 80)
  await sleep(700)
  const gate1 = knobValue('gate')
  results['gate-knob-moved'] = gate1 !== gate0
  pressUndo()
  await expectState('gate-knob-undo-restores-the-value', `present=gate,chorus gate=on/${gate0} chorus=on/${chorus0}`)
  pressRedo()
  await expectState('gate-knob-redo-reapplies-the-value', `present=gate,chorus gate=on/${gate1} chorus=on/${chorus0}`)
  pressUndo()
  await expectState('gate-knob-undone-again', `present=gate,chorus ${base}`)

  // Chorus, the same two edits, with Undo and Redo through the Edit menu.
  await toggle('chorus')
  await expectState('chorus-off', `present=gate,chorus gate=on/${gate0} chorus=off/${chorus0}`)
  await editMenu('Undo')
  await expectState('edit-menu-undo-turns-chorus-back-on', `present=gate,chorus ${base}`)
  await editMenu('Redo')
  await expectState('edit-menu-redo-switches-chorus-off', `present=gate,chorus gate=on/${gate0} chorus=off/${chorus0}`)
  await editMenu('Undo')
  await dragKnob('chorus', 80)
  await sleep(700)
  const chorus1 = knobValue('chorus')
  results['chorus-knob-moved'] = chorus1 !== chorus0
  pressUndo()
  await expectState('chorus-knob-undo-restores-the-value', `present=gate,chorus ${base}`)
  pressRedo()
  await expectState('chorus-knob-redo-reapplies-the-value', `present=gate,chorus gate=on/${gate0} chorus=on/${chorus1}`)

  // Three actions across both devices: three Undos undo exactly them, then the Chorus knob, then the inserts.
  await dragKnob('gate', 80)
  await sleep(700)
  const gate2 = knobValue('gate')
  await toggle('gate')
  await toggle('chorus')
  results['three-actions-applied'] = gate2 !== gate0 && snapshot() === `present=gate,chorus gate=off/${gate2} chorus=off/${chorus1}`
  pressUndo()
  await expectState('undo-1-switches-chorus-on', `present=gate,chorus gate=off/${gate2} chorus=on/${chorus1}`)
  pressUndo()
  await expectState('undo-2-switches-gate-on', `present=gate,chorus gate=on/${gate2} chorus=on/${chorus1}`)
  pressUndo()
  await expectState('undo-3-restores-the-gate-knob', `present=gate,chorus gate=on/${gate0} chorus=on/${chorus1}`)
  pressUndo()
  await expectState('undo-4-restores-the-chorus-knob', `present=gate,chorus gate=on/${gate0} chorus=on/${chorus0}`)
  pressUndo()
  await expectState('undo-5-removes-chorus', `present=gate gate=on/${gate0} chorus=off/missing`)
  pressUndo()
  await expectState('undo-6-removes-the-gate', 'present= gate=off/missing chorus=off/missing')

  Object.defineProperty(window, '__browserFixtureResults', { value: results })
}

main().catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
