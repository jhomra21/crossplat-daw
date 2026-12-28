// Page side of the audio effect fold E2E (driver: audio-effect-fold.browser.test.ts).
//
// The real Timeline mounts over a local project: a Synth track with a Compressor, a Delay and a Utility. A device folds from its chevron
// and from a double-click on its title, as a person does it, and its width is what the panel lays out.
//
// How it could fail, and the scenario that catches each
// - a folded audio effect keeps its full width      -> compressor-chevron-fold-is-a-strip, delay-title-double-click-fold-is-a-strip, utility-chevron-fold-is-a-strip
// - unfolding does not give the full width back     -> <effect>-unfold-restores-the-width
// - the instrument stops folding to a strip         -> instrument-folds-to-a-strip
import '~/index.css'
import { render } from '@solidjs/web'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/solid-router'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { ColorModeProvider } from '@kobalte/core/color-mode'
import { createAudioEffectInstanceId, createDefaultCompressorParams, createDefaultDelayParams, createDefaultSynthParams, createDefaultUtilityParams, type MidiNote } from '@daw-browser/shared'
import Timeline from '~/components/Timeline'
import { AppPreferencesProvider } from '~/context/app-preferences'
import { MidiAccessProvider } from '~/context/midi-access'
import { setLocalEffect, setLocalEffectInstance } from '~/lib/local-effects'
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
const effect = (kind: string) => document.querySelector<HTMLElement>(`[data-effect-kind="${kind}"]`)
const instrument = () => document.querySelector<HTMLElement>('[data-instrument-device]')
const shellOf = (device: HTMLElement | null) => device?.matches('.effect-shell') ? device : device?.querySelector<HTMLElement>('.effect-shell') ?? null
const widthOf = (device: HTMLElement | null) => shellOf(device)?.getBoundingClientRect().width ?? 0
const chevronOf = (device: HTMLElement | null) => device?.querySelector<HTMLElement>('.effect-shell-chevron')
const titleOf = (device: HTMLElement | null) => device?.querySelector('[data-effect-shell-header] > div span')
const isFolded = (device: HTMLElement | null) => shellOf(device)?.dataset.deviceCollapsed === 'true'

const main = async () => {
  const project = await createLocalProject(`Audio effect fold ${crypto.randomUUID()}`)
  const repository = createLocalTimelineRepository(project.id)
  const keys = await repository.createTrack({ name: 'Keys', kind: 'instrument' })
  await repository.createClip({ trackId: keys.id, startSec: 0, duration: 1, name: 'Keys clip', midi: { wave: 'sine', notes } })
  await setLocalEffect(project.id, keys.id, 'instrument', { kind: 'synth', instanceId: `synth:${keys.id}`, params: createDefaultSynthParams() })
  await setLocalEffectInstance(project.id, keys.id, 'compressor', createDefaultCompressorParams(), { instanceId: createAudioEffectInstanceId() })
  await setLocalEffectInstance(project.id, keys.id, 'delay', createDefaultDelayParams(), { instanceId: createAudioEffectInstanceId() })
  await setLocalEffectInstance(project.id, keys.id, 'utility', createDefaultUtilityParams(), { instanceId: createAudioEffectInstanceId() })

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
  await eventually(() => effect('compressor') !== null && effect('delay') !== null && effect('utility') !== null && instrument() !== null)

  const fullWidths = { compressor: widthOf(effect('compressor')), delay: widthOf(effect('delay')), utility: widthOf(effect('utility')) }

  const foldAndUnfold = async (name: string, device: () => HTMLElement | null, fold: () => void, unfold: () => void, fullWidth: number) => {
    fold()
    results[`${name}-fold-is-a-strip`] = await eventually(() => isFolded(device()) && widthOf(device()) <= 40)
    unfold()
    results[`${name}-unfold-restores-the-width`] = await eventually(() => !isFolded(device()) && widthOf(device()) >= fullWidth - 1)
  }

  await foldAndUnfold('compressor-chevron', () => effect('compressor'), () => chevronOf(effect('compressor'))?.click(), () => chevronOf(effect('compressor'))?.click(), fullWidths.compressor)
  await foldAndUnfold('delay-title-double-click', () => effect('delay'), () => titleOf(effect('delay'))?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })), () => titleOf(effect('delay'))?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })), fullWidths.delay)
  await foldAndUnfold('utility-chevron', () => effect('utility'), () => chevronOf(effect('utility'))?.click(), () => chevronOf(effect('utility'))?.click(), fullWidths.utility)
  await foldAndUnfold('instrument', instrument, () => chevronOf(instrument())?.click(), () => chevronOf(instrument())?.click(), widthOf(instrument()))

  Object.defineProperty(window, '__browserFixtureResults', { value: results })
}

main().catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
