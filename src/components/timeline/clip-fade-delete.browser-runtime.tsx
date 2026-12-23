// Page side of the fade-handle Delete E2E (driver: clip-fade-delete.browser.test.ts).
//
// The real Timeline mounts over a local project with an audio clip that has a fade in and a fade out. A fade handle is focused as a
// keyboard user would and a real keydown is dispatched on it, so the timeline's window listener and the handle's own handler both run.
//
// How the contract could fail, and the scenario that catches each
// - Delete deletes the clip instead of the fade        -> delete-resets-the-fade-in-and-keeps-the-clip
// - Backspace opens "Delete this track?"               -> backspace-resets-the-fade-out-without-a-track-dialog
// - The reset is not one undoable step                 -> one-undo-restores-the-fade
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
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { bodySec, freezeWav, rate, tailSec } from '~/components/timeline/track-freeze-rig'
import { drag, settle } from '~/components/timeline/time-selection-editing-rig'

const results: Record<string, boolean> = {}

const clipEl = (id: string) => document.querySelector<HTMLElement>('[data-timeline-clip-id="' + id + '"]')

const handle = (clipId: string, label: string) => clipEl(clipId)?.querySelector<HTMLElement>('[role="slider"][aria-label^="' + label + '"]') ?? null

const value = (clipId: string, label: string) => Number(handle(clipId, label)?.getAttribute('aria-valuenow') ?? Number.NaN)

const keydown = (target: Element, init: KeyboardEventInit) => target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, composed: true, ...init }))

const trackDialogOpen = () => document.querySelector('[role="alertdialog"], [role="dialog"]') !== null

const main = async () => {
  const project = await createLocalProject('Fade delete ' + crypto.randomUUID())
  const repository = createLocalTimelineRepository(project.id)
  const track = await repository.createTrack({ name: 'Audio', kind: 'audio' })
  const asset = await createLocalAsset({ projectId: project.id, file: freezeWav(), metadata: { sourceKind: 'upload', durationSec: bodySec + tailSec, sampleRate: rate, channelCount: 2 } })

  const clip = await repository.createClip({
    trackId: track.id, startSec: 2, duration: 2, name: 'Audio clip', sourceAssetId: asset.id, sourceKind: 'upload',
    sourceDurationSec: bodySec + tailSec, sourceSampleRate: rate, sourceChannelCount: 2,
    fades: { fadeInSec: 1, fadeOutSec: 0.5, fadeInCurve: 0, fadeOutCurve: 0 },
  })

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
  await settle(() => clipEl(clip.id) !== null)

  // The lane settles after the clip first appears, so click again until the clip took the selection.
  await settle(async () => {
    if (clipEl(clip.id)?.getAttribute('aria-pressed') === 'true') return true
    const box = clipEl(clip.id)?.getBoundingClientRect()
    const bodyAt = { x: (box?.left ?? 0) + (box?.width ?? 0) / 2, y: (box?.top ?? 0) + 60 }
    await drag(bodyAt, bodyAt)

    return false
  })

  await settle(() => handle(clip.id, 'Adjust fade in end') !== null)

  // A fade handle focused from the keyboard: Delete resets that fade and leaves the clip.
  handle(clip.id, 'Adjust fade in end')?.focus()
  const fadeIn = handle(clip.id, 'Adjust fade in end')

  if (fadeIn) keydown(fadeIn, { key: 'Delete', code: 'Delete' })
  results['delete-resets-the-fade-in-and-keeps-the-clip'] = await settle(() => value(clip.id, 'Adjust fade in end') === 0) && clipEl(clip.id) !== null && !trackDialogOpen()

  // Backspace on the fade out start handle does the same and never reaches the track delete.
  handle(clip.id, 'Adjust fade out start')?.focus()
  const fadeOut = handle(clip.id, 'Adjust fade out start')

  if (fadeOut) keydown(fadeOut, { key: 'Backspace', code: 'Backspace' })
  results['backspace-resets-the-fade-out-without-a-track-dialog'] = await settle(() => value(clip.id, 'Adjust fade out start') === 0) && clipEl(clip.id) !== null && !trackDialogOpen()

  // Each reset is one history entry: two undos bring both fades back.
  // The reset is on the undo stack once it is persisted.
  await settle(async () => (await repository.loadSnapshot()).clips.find((candidate) => candidate.id === clip.id)?.fades?.fadeOutSec === 0)
  const undo = () => keydown(document.activeElement ?? document.body, { key: 'z', code: 'KeyZ', ctrlKey: true, metaKey: true })
  undo()
  const outBack = await settle(() => Math.abs(value(clip.id, 'Adjust fade out start') - 0.5) < 0.01) && value(clip.id, 'Adjust fade in end') === 0
  undo()
  results['one-undo-restores-the-fade'] = outBack && await settle(() => Math.abs(value(clip.id, 'Adjust fade in end') - 1) < 0.01)

  Object.defineProperty(window, '__browserFixtureResults', { value: results })
}

main().catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
