// Page side of the Consolidate E2E (driver: consolidate-between-clips.browser.test.ts).
//
// The real Timeline mounts over a seeded local project; clips are clicked with pointer events at screen coordinates and every edit is
// a key press, so the keyboard handler, the clip actions, the commit and undo run as they do for a person. Outcomes are read back
// from the local timeline repository, not from the DOM, except the selection, which is read from the DOM.
//
// How the contract could fail, and the scenario that catches each
// - A merged clip lies over a clip that was not selected       -> consolidate-with-an-unselected-clip-between-is-refused, and every scenario checks the stored rows
// - The refusal changes the project or adds an undo step       -> consolidate-with-an-unselected-clip-between-is-refused
// - Selecting the clip between no longer merges the three      -> consolidate-of-every-clip-in-a-run-merges-them-and-selects-the-result
// - Consolidate keeps a gap with nothing in it from being silence -> consolidate-over-a-gap-keeps-the-gap-as-silence
// - Audio consolidate stops being refused                      -> consolidate-of-audio-clips-is-still-refused
// - A time selection leaves a clip under the merged clip        -> consolidate-of-a-time-selection-takes-the-clips-inside-it
// - Undo or redo is more than one step                         -> every merge scenario undoes and redoes
// - The merge is not stored                                    -> the-consolidated-clip-is-still-there-after-a-reload
import '~/index.css'
import { render } from '@solidjs/web'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/solid-router'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { ColorModeProvider } from '@kobalte/core/color-mode'
import type { JsonValue } from '@daw-browser/shared'
import Timeline from '~/components/Timeline'
import { AppPreferencesProvider } from '~/context/app-preferences'
import { MidiAccessProvider } from '~/context/midi-access'
import { defaultAppPreferences } from '~/lib/preferences/app-preferences'
import { createLocalAsset } from '~/lib/local-assets'
import { createLocalProject } from '~/lib/local-project-db'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { drag, key, near, round, settle, sleep, type Modifiers } from '~/components/timeline/time-selection-editing-rig'
import { bodySec, freezeWav, rate, tailSec } from '~/components/timeline/track-freeze-rig'

const results: Record<string, boolean> = {}
const data: Record<string, JsonValue> = {}
const midi = { wave: 'sine' as const, notes: [{ id: 'n', beat: 0, length: 2, pitch: 60, velocity: 1 }] }
const clipEl = (id: string) => document.querySelector<HTMLElement>('[data-timeline-clip-id="' + id + '"]')
const laneEl = (trackId: string) => document.querySelector<HTMLElement>('[data-timeline-track-lane="' + trackId + '"]')
const dialogText = () => document.querySelector('[role="dialog"], [role="alertdialog"]')?.textContent ?? ''
const selectedClipIds = () => [...document.querySelectorAll<HTMLElement>('[data-timeline-clip-id][aria-pressed="true"]')].map((element) => element.dataset.timelineClipId ?? '').sort()

const main = async () => {
  const project = await createLocalProject('Consolidate between clips ' + crypto.randomUUID())
  const repository = createLocalTimelineRepository(project.id)
  const keys = await repository.createTrack({ name: 'Keys', kind: 'instrument' })
  const keysA = await repository.createClip({ trackId: keys.id, startSec: 1, duration: 2, name: 'Keys A', midi })
  const keysB = await repository.createClip({ trackId: keys.id, startSec: 4, duration: 2, name: 'Keys B', midi })
  const keysC = await repository.createClip({ trackId: keys.id, startSec: 7, duration: 2, name: 'Keys C', midi })
  const pad = await repository.createTrack({ name: 'Pad', kind: 'instrument' })
  const padA = await repository.createClip({ trackId: pad.id, startSec: 1, duration: 2, name: 'Pad A', midi })
  const padB = await repository.createClip({ trackId: pad.id, startSec: 4, duration: 2, name: 'Pad B', midi })
  const audio = await repository.createTrack({ name: 'Audio', kind: 'audio' })
  const asset = await createLocalAsset({ projectId: project.id, file: freezeWav(), metadata: { sourceKind: 'upload', durationSec: bodySec + tailSec, sampleRate: rate, channelCount: 2 } })

  const audioClip = (name: string, startSec: number) => repository.createClip({
    trackId: audio.id, startSec, duration: 2, name, sourceAssetId: asset.id, sourceKind: 'upload',
    sourceDurationSec: bodySec + tailSec, sourceSampleRate: rate, sourceChannelCount: 2,
  })

  const audioA = await audioClip('Audio A', 1)
  const audioB = await audioClip('Audio B', 4)
  const everyTrack = [keys.id, pad.id, audio.id]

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

  const mount = () => render(() => <RouterProvider router={createRouter({ routeTree: route, history: createMemoryHistory({ initialEntries: ['/'] }) })} />, document.body)
  const ready = () => settle(() => clipEl(keysA.id) !== null && clipEl(audioB.id) !== null)
  let unmount = mount()
  await ready()
  await sleep(500)

  // Time <-> pixels from Keys A, which is 2 s wide, before anything is edited.
  const origin = clipEl(keysA.id)?.getBoundingClientRect()
  const pps = (origin?.width ?? 0) / 2
  const xOf = (sec: number) => (origin?.left ?? 0) + (sec - 1) * pps
  const secOf = (x: number) => 1 + (x - (origin?.left ?? 0)) / pps
  const laneY = (trackId: string) => (laneEl(trackId)?.getBoundingClientRect().top ?? 0) + 60

  const clickClip = async (id: string, modifiers: Modifiers = {}) => {
    const box = clipEl(id)?.getBoundingClientRect()

    if (box) await drag({ x: box.left + box.width / 2, y: box.top + 8 }, { x: box.left + box.width / 2, y: box.top + 8 }, modifiers)
  }

  // An empty spot left of every clip: a click there clears the clip selection and the range.
  const clear = () => drag({ x: xOf(0.3), y: laneY(keys.id) }, { x: xOf(0.3), y: laneY(keys.id) })
  const rows = async (trackId: string) => (await repository.loadSnapshot()).clips.filter((clip) => clip.trackId === trackId).sort((x, y) => x.startSec - y.startSec)
  const clipSpans = async (trackId: string) => (await rows(trackId)).map((clip) => [round(clip.startSec), round(clip.duration)])
  const world = async () => JSON.stringify(await Promise.all(everyTrack.map(clipSpans)))
  const sameClipSpans = (a: number[][], b: number[][]) => a.length === b.length && a.every((entry, index) => near(entry[0] ?? Number.NaN, b[index]?.[0] ?? Number.NaN, 0.02) && near(entry[1] ?? Number.NaN, b[index]?.[1] ?? Number.NaN, 0.02))
  const seed = await world()
  const overlaps: string[] = []

  // The project invariant: no two stored clips overlap on a track, whatever step the scenario is at.
  const checkStored = async (step: string) => {
    for (const trackId of everyTrack) {
      const list = await rows(trackId)

      list.forEach((clip, index) => {
        const previous = list[index - 1]

        if (previous && clip.startSec < previous.startSec + previous.duration - 0.001) overlaps.push(step + ': ' + trackId.slice(-4) + ' ' + round(previous.startSec) + '+' + round(previous.duration) + ' / ' + round(clip.startSec))
      })
    }
  }

  const dismiss = async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    document.querySelector('[role="dialog"], [role="alertdialog"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await sleep(500)
  }

  const scenario = async (name: string, run: () => Promise<boolean>) => {
    try {
      results[name] = await run()
    } catch (error) {
      results[name] = false
      data[name + '-error'] = String(error instanceof Error ? error.stack : error)
    }
  }

  const rowCount = (trackId: string, count: number) => settle(async () => (await rows(trackId)).length === count)
  const worldIs = (expected: string) => settle(async () => (await world()) === expected)

  // Undo, redo, undo: each is one key press, and the last returns the project to the seed.
  const undoRedoUndo = async (trackId: string, count: number) => {
    const before = await world()
    key('z')
    const undone = await worldIs(seed)
    await checkStored('undo')
    key('z', true)
    const redone = await rowCount(trackId, count)
    await checkStored('redo')
    const afterRedo = await world()
    key('z')
    const restored = await worldIs(seed)
    await checkStored('undo-again')

    return undone && redone && restored && afterRedo === before
  }

  const refusal = async () => {
    await settle(async () => dialogText() !== '')
    const notice = dialogText()
    await dismiss()

    return notice
  }

  await scenario('consolidate-with-an-unselected-clip-between-is-refused', async () => {
    await clear()
    await clickClip(keysA.id)
    await clickClip(keysC.id, { shiftKey: true })
    const picked = selectedClipIds().join() === [keysA.id, keysC.id].sort().join()
    key('j')
    const notice = await refusal()
    await sleep(300)
    await checkStored('refused')
    data.refused = { notice, keys: await clipSpans(keys.id) }
    // A refused command is not an undo step: the undo that follows has nothing of this command to take back.
    key('z')
    await sleep(500)
    await checkStored('refused-then-undo')

    return picked && notice.includes('Consolidate refused') && notice.includes('not selected') && (await world()) === seed
  })

  await scenario('consolidate-of-every-clip-in-a-run-merges-them-and-selects-the-result', async () => {
    await clear()
    await clickClip(keysA.id)
    await clickClip(keysB.id, { shiftKey: true })
    await clickClip(keysC.id, { shiftKey: true })
    key('j')
    const merged = await rowCount(keys.id, 1)
    const [clip] = await rows(keys.id)
    const selected = await settle(async () => clip !== undefined && selectedClipIds().join() === clip.id)
    await checkStored('merged')
    data.merged = { keys: await clipSpans(keys.id), notes: clip?.midi?.notes.length ?? null }

    return merged && !!clip && near(clip.startSec, 1) && near(clip.duration, 8) && clip.midi?.notes.length === 3 && selected && await undoRedoUndo(keys.id, 1)
  })

  await scenario('consolidate-over-a-gap-keeps-the-gap-as-silence', async () => {
    await clear()
    await clickClip(padA.id)
    await clickClip(padB.id, { shiftKey: true })
    key('j')
    const merged = await rowCount(pad.id, 1)
    const [clip] = await rows(pad.id)
    await checkStored('gap-merged')
    data.gap = { pad: await clipSpans(pad.id), beats: clip?.midi?.notes.map((note) => note.beat) ?? [] }

    return merged && !!clip && near(clip.startSec, 1) && near(clip.duration, 5) && clip.midi?.notes.length === 2 && await undoRedoUndo(pad.id, 1)
  })

  await scenario('consolidate-of-audio-clips-is-still-refused', async () => {
    await clear()
    await clickClip(audioA.id)
    await clickClip(audioB.id, { shiftKey: true })
    key('j')
    const notice = await refusal()
    await checkStored('audio-refused')
    data.audioRefused = { notice }

    return notice.includes('Consolidate refused') && notice.includes('audio clips is not available yet') && (await world()) === seed
  })

  await scenario('consolidate-of-a-time-selection-takes-the-clips-inside-it', async () => {
    await clear()
    await drag({ x: xOf(2), y: laneY(keys.id) }, { x: xOf(8), y: laneY(keys.id) })
    key('j')
    const merged = await rowCount(keys.id, 3)
    await checkStored('range-merged')
    const spans = await clipSpans(keys.id)
    data.range = { keys: spans }

    return merged && sameClipSpans(spans, [[1, 1], [2, 6], [8, 1]]) && await undoRedoUndo(keys.id, 3)
  })

  await scenario('the-consolidated-clip-is-still-there-after-a-reload', async () => {
    await clear()
    await clickClip(padA.id)
    await clickClip(padB.id, { shiftKey: true })
    key('j')
    await rowCount(pad.id, 1)
    const [clip] = await rows(pad.id)
    // A reload: the timeline is torn down and mounted again over what is stored.
    unmount()
    unmount = mount()
    await ready()
    await sleep(500)
    const box = clip ? clipEl(clip.id)?.getBoundingClientRect() : undefined
    const lane = laneEl(pad.id)?.getBoundingClientRect()
    await checkStored('after-reload')
    data.reload = { pad: await clipSpans(pad.id), drawnAt: box ? round(secOf(box.left)) : null }

    return !!clip && (await rows(pad.id)).length === 1 && !!box && !!lane && near(secOf(box.left), 1) && near(secOf(box.right), 6) && box.top >= lane.top - 2 && box.bottom <= lane.bottom + 2
  })

  results['stored-clips-never-overlap-at-any-step'] = overlaps.length === 0
  data.overlaps = overlaps

  Object.defineProperty(window, '__browserFixtureData', { value: data, configurable: true })
  Object.defineProperty(window, '__browserFixtureResults', { value: results, configurable: true })
}

main().catch((error) => {
  Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) })
})
