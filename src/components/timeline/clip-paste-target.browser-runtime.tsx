// Page side of the paste-target E2E (driver: clip-paste-target.browser.test.ts).
//
// The real Timeline mounts over a seeded local project; clips and lanes are clicked with pointer events at screen coordinates and
// every edit is a key press, so the keyboard handler, the clip actions, project control and undo run as they do for a person.
// Outcomes are read back from the local timeline repository, not from the DOM, except the selection, which is read from the DOM.
// Web has no Paste item in the Edit menu or the clip and lane context menus: the keyboard (and the desktop menu, which runs the same
// command) is the only way in.
//
// How the contract could fail, and the scenario that catches each
// - Paste ignores the clicked lane and lands on the source track -> copy-pastes-on-the-clicked-lane-and-selects-the-pasted-clip, cut-pastes-on-the-clicked-lane
// - A time selection pastes on its source tracks or replaces nothing -> time-selection-paste-keeps-the-track-layout-from-the-clicked-lane-and-replaces-its-span
// - Several tracks collapse onto one track or lose their order -> clips-of-two-tracks-keep-their-layout-from-the-clicked-lane
// - A paste with no room for its tracks lands anyway          -> paste-past-the-last-track-is-refused
// - A clip lands on a track of the other kind                 -> midi-onto-an-audio-track-is-refused, audio-onto-an-instrument-track-is-refused
// - Paste on the source lane stops working                    -> paste-on-the-source-lane-still-lands-there
// - The marker or the time is stale after a click on a clip   -> paste-after-a-click-on-a-clip-of-another-track-lands-at-the-click
// - A paste leaves overlapping clips                          -> paste-replaces-what-it-lands-on, and every scenario checks the stored rows
// - Undo or redo is more than one step                        -> every scenario undoes and redoes its paste
// - The paste is not stored                                   -> the-paste-is-still-there-after-a-reload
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
const rangeRects = () => [...document.querySelectorAll<HTMLElement>('div[class*="bg-blue-400/12"]')].map((element) => element.getBoundingClientRect())
const dialogText = () => document.querySelector('[role="dialog"], [role="alertdialog"]')?.textContent ?? ''
const selectedClipIds = () => [...document.querySelectorAll<HTMLElement>('[data-timeline-clip-id][aria-pressed="true"]')].map((element) => element.dataset.timelineClipId ?? '').sort()

const main = async () => {
  const project = await createLocalProject('Clip paste target ' + crypto.randomUUID())
  const repository = createLocalTimelineRepository(project.id)
  const one = await repository.createTrack({ name: 'One', kind: 'instrument' })
  const oneA = await repository.createClip({ trackId: one.id, startSec: 1, duration: 2, name: 'One A', midi })
  const two = await repository.createTrack({ name: 'Two', kind: 'instrument' })
  const twoA = await repository.createClip({ trackId: two.id, startSec: 1, duration: 2, name: 'Two A', midi })
  const audio = await repository.createTrack({ name: 'Audio', kind: 'audio' })
  const asset = await createLocalAsset({ projectId: project.id, file: freezeWav(), metadata: { sourceKind: 'upload', durationSec: bodySec + tailSec, sampleRate: rate, channelCount: 2 } })

  const audioA = await repository.createClip({
    trackId: audio.id, startSec: 1, duration: 2, name: 'Audio A', sourceAssetId: asset.id, sourceKind: 'upload',
    sourceDurationSec: bodySec + tailSec, sourceSampleRate: rate, sourceChannelCount: 2,
  })

  const four = await repository.createTrack({ name: 'Four', kind: 'instrument' })
  await repository.createClip({ trackId: four.id, startSec: 4, duration: 3, name: 'Four A', midi })
  const five = await repository.createTrack({ name: 'Five', kind: 'instrument' })
  const six = await repository.createTrack({ name: 'Six', kind: 'instrument' })
  const everyTrack = [one.id, two.id, audio.id, four.id, five.id, six.id]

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
  const ready = () => settle(() => clipEl(oneA.id) !== null && clipEl(audioA.id) !== null && laneEl(six.id) !== null)
  let unmount = mount()
  await ready()
  await sleep(500)

  // Time <-> pixels from One A, which is 2 s wide, before anything is edited.
  const origin = clipEl(oneA.id)?.getBoundingClientRect()
  const pps = (origin?.width ?? 0) / 2
  const xOf = (sec: number) => (origin?.left ?? 0) + (sec - 1) * pps
  const secOf = (x: number) => 1 + (x - (origin?.left ?? 0)) / pps
  const laneY = (trackId: string) => (laneEl(trackId)?.getBoundingClientRect().top ?? 0) + 60

  const clickLane = async (trackId: string, sec: number) => {
    laneEl(trackId)?.scrollIntoView({ block: 'nearest' })
    await sleep(80)
    await drag({ x: xOf(sec), y: laneY(trackId) }, { x: xOf(sec), y: laneY(trackId) })
  }

  const clickClip = async (id: string, modifiers: Modifiers = {}) => {
    const box = clipEl(id)?.getBoundingClientRect()

    if (box) await drag({ x: box.left + box.width / 2, y: box.top + 8 }, { x: box.left + box.width / 2, y: box.top + 8 }, modifiers)
  }

  // An empty spot left of every clip: a click there clears the clip selection and the range.
  const clear = () => clickLane(one.id, 0.3)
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

    return { ok: undone && redone && restored && afterRedo === before }
  }

  await scenario('copy-pastes-on-the-clicked-lane-and-selects-the-pasted-clip', async () => {
    await clear()
    await clickClip(oneA.id)
    key('c')
    await clickLane(five.id, 6)
    key('v')
    const landed = await rowCount(five.id, 1)
    const [pasted] = await rows(five.id)
    const selected = await settle(async () => pasted !== undefined && selectedClipIds().join() === pasted.id)
    await checkStored('paste')
    const sourceKept = sameClipSpans(await clipSpans(one.id), [[1, 2]])
    data.copyPaste = { five: await clipSpans(five.id), one: await clipSpans(one.id), selected: selectedClipIds() }
    const history = await undoRedoUndo(five.id, 1)

    return landed && !!pasted && near(pasted.startSec, 6) && near(pasted.duration, 2) && selected && sourceKept && history.ok
  })

  await scenario('cut-pastes-on-the-clicked-lane', async () => {
    await clear()
    await clickClip(twoA.id)
    key('x')
    await rowCount(two.id, 0)
    await clickLane(six.id, 4)
    key('v')
    const landed = await rowCount(six.id, 1)
    const [pasted] = await rows(six.id)
    const cutSelected = await settle(async () => pasted !== undefined && selectedClipIds().join() === pasted.id)
    await checkStored('cut-paste')
    data.cutPaste = { six: await clipSpans(six.id), two: await clipSpans(two.id), selected: selectedClipIds() }
    const movedOver = (await rows(two.id)).length === 0
    // The cut and the paste are two steps.
    key('z')
    await rowCount(six.id, 0)
    key('z')
    const restored = await worldIs(seed)
    await checkStored('cut-paste-undone')

    return landed && !!pasted && near(pasted.startSec, 4) && movedOver && cutSelected && restored
  })

  await scenario('time-selection-paste-keeps-the-track-layout-from-the-clicked-lane-and-replaces-its-span', async () => {
    await clear()
    await drag({ x: xOf(1.5), y: laneY(one.id) }, { x: xOf(2.5), y: laneY(two.id) })
    key('c')
    await clickLane(four.id, 3.5)
    key('v')
    const landed = await rowCount(five.id, 1) && await rowCount(four.id, 2)
    await sleep(500)
    // One rectangle per track of the range.
    const rects = rangeRects()
    const rect = rects[0]
    const fourLane = laneEl(four.id)?.getBoundingClientRect()
    const fiveLane = laneEl(five.id)?.getBoundingClientRect()
    const rangeOnTarget = !!rect && !!fourLane && !!fiveLane && near(secOf(rect.left), 3.5) && near(secOf(rect.right), 4.5) && rects.length === 2 && near(rects[0]?.top ?? 0, fourLane.top, 2) && near(rects[1]?.bottom ?? 0, fiveLane.bottom, 2)
    await checkStored('time-paste')
    const fourSpans = await clipSpans(four.id)
    const fiveSpans = await clipSpans(five.id)
    const sources = sameClipSpans(await clipSpans(one.id), [[1, 2]]) && sameClipSpans(await clipSpans(two.id), [[1, 2]])
    data.timePaste = {
      four: fourSpans,
      five: fiveSpans,
      rangeOnTarget,
    }
    const history = await undoRedoUndo(five.id, 1)

    return landed && sameClipSpans(fourSpans, [[3.5, 1], [4.5, 2.5]]) && sameClipSpans(fiveSpans, [[3.5, 1]]) && rangeOnTarget && sources && history.ok
  })

  await scenario('clips-of-two-tracks-keep-their-layout-from-the-clicked-lane', async () => {
    await clear()
    await clickClip(oneA.id)
    await clickClip(twoA.id, { shiftKey: true })
    const both = selectedClipIds().length === 2
    key('c')
    await clickLane(four.id, 6)
    key('v')
    const landed = await rowCount(five.id, 1) && await rowCount(four.id, 2)
    const pastedIds = [...(await rows(four.id)).filter((clip) => near(clip.startSec, 6)), ...(await rows(five.id))].map((clip) => clip.id).sort()
    const selected = await settle(async () => pastedIds.length === 2 && selectedClipIds().join() === pastedIds.join())
    await checkStored('two-track-paste')
    data.twoTracks = { four: await clipSpans(four.id), five: await clipSpans(five.id), six: await clipSpans(six.id), selected: selectedClipIds() }
    const sixEmpty = (await rows(six.id)).length === 0
    const history = await undoRedoUndo(five.id, 1)

    return both && landed && sixEmpty && selected && history.ok
  })

  await scenario('paste-past-the-last-track-is-refused', async () => {
    await clear()
    await clickClip(oneA.id)
    await clickClip(twoA.id, { shiftKey: true })
    key('c')
    await clickLane(six.id, 6)
    key('v')
    await settle(async () => dialogText() !== '')
    const notice = dialogText()
    await dismiss()
    await checkStored('refused-past-the-end')
    data.pastTheEnd = { notice }

    return notice.includes('Paste refused') && (await world()) === seed
  })

  await scenario('midi-onto-an-audio-track-is-refused', async () => {
    await clear()
    await clickClip(oneA.id)
    key('c')
    await clickLane(audio.id, 6)
    key('v')
    await settle(async () => dialogText() !== '')
    const notice = dialogText()
    await dismiss()
    await checkStored('refused-midi-onto-audio')
    data.midiOntoAudio = { notice }

    return notice.includes('Paste refused') && (await world()) === seed
  })

  await scenario('audio-onto-an-instrument-track-is-refused', async () => {
    await clear()
    await clickClip(audioA.id)
    key('c')
    await clickLane(five.id, 6)
    key('v')
    await settle(async () => dialogText() !== '')
    const notice = dialogText()
    await dismiss()
    await checkStored('refused-audio-onto-instrument')
    data.audioOntoInstrument = { notice }

    return notice.includes('Paste refused') && (await world()) === seed
  })

  await scenario('paste-on-the-source-lane-still-lands-there', async () => {
    await clear()
    await clickClip(oneA.id)
    key('c')
    await clickLane(one.id, 6)
    key('v')
    const landed = await rowCount(one.id, 2)
    const [, sameLanePasted] = await rows(one.id)
    const sameLaneSelected = await settle(async () => sameLanePasted !== undefined && selectedClipIds().join() === sameLanePasted.id)
    await checkStored('same-lane-paste')
    const spansNow = await clipSpans(one.id)
    const history = await undoRedoUndo(one.id, 2)

    return landed && sameClipSpans(spansNow, [[1, 2], [6, 2]]) && sameLaneSelected && history.ok
  })

  await scenario('paste-replaces-what-it-lands-on', async () => {
    await clear()
    await clickClip(oneA.id)
    key('c')
    await clickLane(four.id, 3.5)
    key('v')
    const landed = await rowCount(four.id, 2)
    await checkStored('replace-paste')
    const spansNow = await clipSpans(four.id)
    data.replace = { four: spansNow }
    const history = await undoRedoUndo(four.id, 2)

    return landed && sameClipSpans(spansNow, [[3.5, 2], [5.5, 1.5]]) && history.ok
  })

  await scenario('paste-after-a-click-on-a-clip-of-another-track-lands-at-the-click', async () => {
    await clear()
    await clickClip(oneA.id)
    key('c')
    // Four A spans 4-7 s: the click lands on its body, which selects it and places the marker there.
    await clickLane(four.id, 5)
    key('v')
    const landed = await rowCount(four.id, 2)
    await checkStored('paste-after-clip-click')
    const spansNow = await clipSpans(four.id)
    data.afterClipClick = { four: spansNow, one: await clipSpans(one.id) }
    const history = await undoRedoUndo(four.id, 2)

    return landed && sameClipSpans(spansNow, [[4, 1], [5, 2]]) && sameClipSpans(await clipSpans(one.id), [[1, 2]]) && history.ok
  })

  await scenario('the-paste-is-still-there-after-a-reload', async () => {
    await clear()
    await clickClip(oneA.id)
    key('c')
    await clickLane(five.id, 6)
    key('v')
    await rowCount(five.id, 1)
    const [pasted] = await rows(five.id)
    // A reload: the timeline is torn down and mounted again over what is stored.
    unmount()
    unmount = mount()
    await ready()
    await sleep(500)
    const box = pasted ? clipEl(pasted.id)?.getBoundingClientRect() : undefined
    const lane = laneEl(five.id)?.getBoundingClientRect()
    await checkStored('after-reload')
    const reloaded = await rows(five.id)
    data.reload = { five: await clipSpans(five.id), drawnAt: box ? round(secOf(box.left)) : null }

    return !!pasted && reloaded.length === 1 && !!box && !!lane && near(secOf(box.left), 6) && box.top >= lane.top - 2 && box.bottom <= lane.bottom + 2
  })

  results['stored-clips-never-overlap-at-any-step'] = overlaps.length === 0
  data.overlaps = overlaps

  Object.defineProperty(window, '__browserFixtureData', { value: data, configurable: true })
  Object.defineProperty(window, '__browserFixtureResults', { value: results, configurable: true })
}

main().catch((error) => {
  Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) })
})
