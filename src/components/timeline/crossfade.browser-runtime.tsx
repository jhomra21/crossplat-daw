// Page side of the crossfade E2E (driver: crossfade.browser.test.ts).
//
// The real Timeline mounts over a seeded local project of audio clips whose files reach past their trimmed edges. Crossfades are made with
// pointer drags on the fade handles and with Create Fade/Crossfade (Cmd+Alt+F on a Mac, Ctrl+Alt+F on Windows) over a time selection, then
// edited, deleted, undone and reread from a fresh repository. Outcomes are read from the stored clip rows, never from the DOM alone.
//
// How the contract could fail, and the scenario that catches each
// - Dragging a fade handle past the clip edge does nothing     -> drag-fade-out-end-over-the-next-clip-makes-a-crossfade, drag-fade-in-start-over-the-previous-clip-makes-a-crossfade
// - Both clips keep fade handles the crossfade replaces        -> crossfade-replaces-both-clips-own-fade-handles
// - The slope handle or the ends do not edit the crossfade     -> slope-handle-drag-changes-the-curve, end-handle-drag-resizes-the-crossfade
// - Delete on a handle misses, or takes the clips with it      -> delete-on-a-crossfade-handle-removes-only-the-crossfade
// - An edit is more than one undo step, or does not redo       -> undo-is-one-step-and-redo-reapplies, delete-is-one-undo-step
// - The crossfade is not saved                                  -> a-fresh-repository-holds-the-crossfade
// - The shortcut is missing on a platform or crossfades the wrong span -> mac-shortcut-crossfades-the-selected-span, windows-shortcut-crossfades-the-selected-span
// - A range over one clip's edge does not fade it              -> range-over-a-clip-start-makes-a-plain-fade-in
// - A range with no edge fades or crossfades anyway            -> range-inside-one-clip-is-refused
// - The crossfade reaches past the audio the clips have        -> range-is-clamped-to-the-audio-beyond-the-edges, clips-with-no-audio-beyond-their-edges-are-refused
// - Moving a clip away leaves an overlap, or loses the way back -> moving-a-clip-away-deactivates-the-crossfade-and-undo-restores-it
// - A frozen track is edited                                    -> frozen-track-crossfade-is-refused
// - Stored clips overlap after any of the above                 -> stored-rows-never-overlap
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
import { setLocalTrackFreeze } from '~/lib/freeze/local-track-freeze-store'
import { createLocalProject } from '~/lib/local-project-db'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { drag, near, onPlatform, pointer, settle, sleep } from '~/components/timeline/time-selection-editing-rig'
import { bodySec, freezeOf, freezeWav, rate, renderedBpm, tailSec } from '~/components/timeline/track-freeze-rig'

const results: Record<string, boolean> = {}
const data: Record<string, JsonValue> = {}
const sourceSec = 6
const clipEl = (id: string) => document.querySelector<HTMLElement>('[data-timeline-clip-id="' + id + '"]')
const laneEl = (trackId: string) => document.querySelector<HTMLElement>('[data-timeline-track-lane="' + trackId + '"]')
const overlayEl = (incomingId: string) => document.querySelector<HTMLElement>('[data-crossfade-for="' + incomingId + '"]')
const dialogText = () => document.querySelector('[role="dialog"], [role="alertdialog"]')?.textContent ?? ''

const main = async () => {
  const project = await createLocalProject('Crossfades ' + crypto.randomUUID())
  const repository = createLocalTimelineRepository(project.id)
  const asset = await createLocalAsset({ projectId: project.id, file: freezeWav(sourceSec, 0), metadata: { sourceKind: 'upload', durationSec: sourceSec, sampleRate: rate, channelCount: 2 } })

  const audio = (trackId: string, name: string, startSec: number, duration: number, bufferOffsetSec: number) => repository.createClip({
    trackId, startSec, duration, name, bufferOffsetSec, sourceAssetId: asset.id, sourceAssetKey: asset.id, sourceKind: 'upload',
    sourceDurationSec: sourceSec, sourceSampleRate: rate, sourceChannelCount: 2,
  })

  // Two touching clips: the first has 4 s of file after its end, the second 1 s before its start.
  const pair = async (name: string, kind: 'roomy' | 'no-preroll' | 'whole-file' = 'roomy') => {
    const track = await repository.createTrack({ name, kind: 'audio' })
    const first = await audio(track.id, name + ' A', 2, 2, 0)
    const second = await audio(track.id, name + ' B', 4, 2, kind === 'roomy' ? 1 : 0)

    return { track, first, second }
  }

  const dragOut = await pair('Drag out')
  const dragIn = await pair('Drag in')
  const mac = await pair('Mac')
  const windows = await pair('Windows')
  const limits = await pair('Limits', 'no-preroll')
  const moving = await pair('Moving')
  const frozen = await pair('Frozen')
  const single = await repository.createTrack({ name: 'Single', kind: 'audio' })
  const lone = await audio(single.id, 'Lone', 2, 2, 0)
  const bare = await repository.createTrack({ name: 'Bare', kind: 'audio' })
  // The first clip plays the last 3 s of the file and the second the first 3 s, so neither has file past its edges at the border.
  const bareFirst = await audio(bare.id, 'Bare A', 2, 3, 3)
  const bareSecond = await audio(bare.id, 'Bare B', 5, 3, 0)
  const freezeAsset = await createLocalAsset({ projectId: project.id, file: freezeWav(), metadata: { sourceKind: 'freeze', durationSec: bodySec + tailSec, sampleRate: rate, channelCount: 2 } })
  await setLocalTrackFreeze(project.id, freezeOf(frozen.track.id, freezeAsset.id, renderedBpm, bodySec, tailSec, 'another-clip'))
  const trackIds = [dragOut, dragIn, mac, windows, limits, moving, frozen].map((entry) => entry.track.id).concat(single.id, bare.id)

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
  await settle(() => clipEl(dragOut.first.id) !== null && clipEl(bareSecond.id) !== null)
  await sleep(600)

  const origin = clipEl(dragOut.first.id)?.getBoundingClientRect()
  const pps = (origin?.width ?? 0) / 2
  const xOf = (sec: number) => (origin?.left ?? 0) + (sec - 2) * pps
  const laneY = (trackId: string) => (laneEl(trackId)?.getBoundingClientRect().top ?? 0) + 60

  const rows = async (id: string, snapshot?: Awaited<ReturnType<typeof repository.loadSnapshot>>) => (snapshot ?? await repository.loadSnapshot()).clips
    .filter((clip) => clip.trackId === id).sort((x, y) => x.startSec - y.startSec)

  const stored = async (clipId: string) => (await repository.loadSnapshot()).clips.find((clip) => clip.id === clipId)
  const fadesOf = async (clipId: string) => (await stored(clipId))?.fades

  // Every action is followed by this: stored clips on a track never overlap, whatever is played.
  let overlapChecks = 0
  const overlapping: string[] = []

  const checkNoOverlap = async () => {
    const snapshot = await repository.loadSnapshot()
    overlapChecks += 1

    for (const id of trackIds) {
      const list = await rows(id, snapshot)

      list.forEach((clip, index) => {
        const next = list[index + 1]

        if (next && clip.startSec + clip.duration > next.startSec + 1e-6) overlapping.push(clip.name + ' / ' + next.name)
      })
    }
  }

  const scenario = async (name: string, run: () => Promise<boolean>) => {
    try {
      results[name] = await run()
    } catch (error) {
      results[name] = false
      data[name + '-error'] = String(error instanceof Error ? error.stack : error)
    }

    await checkNoOverlap()
  }

  const hover = async (clipId: string) => {
    clipEl(clipId)?.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }))
    await sleep(80)
  }

  const handle = (scope: ParentNode | null, label: string) => scope?.querySelector<HTMLElement>('[aria-label^="' + label + '"]') ?? null

  const dragHandle = async (element: HTMLElement | null, dxPx: number, dyPx = 0) => {
    const box = element?.getBoundingClientRect()

    if (!element || !box) return false
    const x = box.left + box.width / 2
    const y = box.top + box.height / 2
    pointer(element, 'pointerdown', x, y)

    for (let step = 1; step <= 6; step++) {
      pointer(window, 'pointermove', x + dxPx * step / 6, y + dyPx * step / 6)
      await sleep(30)
    }

    // The draft applies at the next flush; releasing before it would commit nothing.
    await sleep(100)
    pointer(window, 'pointerup', x + dxPx, y + dyPx)
    await sleep(300)

    return true
  }

  // A refusal opens a modal notice that would swallow the next scenario's keys.
  const dismissNotice = async () => {
    const notice = dialogText()
    document.querySelector<HTMLElement>('[role="dialog"] button, [role="alertdialog"] button')?.click()
    await settle(async () => dialogText() === '')

    return notice
  }

  const pressKey = (init: KeyboardEventInit) => window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, composed: true, ...init }))
  const undo = () => pressKey({ key: 'z', code: 'KeyZ', metaKey: true, ctrlKey: true })
  const redo = () => pressKey({ key: 'z', code: 'KeyZ', metaKey: true, ctrlKey: true, shiftKey: true })
  const createFadeMac = () => pressKey({ key: 'ƒ', code: 'KeyF', metaKey: true, altKey: true })
  const createFadeWindows = () => pressKey({ key: 'f', code: 'KeyF', ctrlKey: true, altKey: true })

  const crossfade = async (incomingId: string) => {
    const fades = await fadesOf(incomingId)

    return { before: fades?.crossfadeBeforeSec ?? null, after: fades?.fadeInSec ?? null }
  }

  const hasCrossfade = async (incomingId: string, before: number, after: number) => {
    const value = await crossfade(incomingId)

    return value.before !== null && near(value.before, before, 0.08) && near(value.after ?? Number.NaN, after, 0.08)
  }

  const selectRange = (trackId: string, startSec: number, endSec: number) => drag({ x: xOf(startSec), y: laneY(trackId) }, { x: xOf(endSec), y: laneY(trackId) })

  // ---- drags ----
  await scenario('drag-fade-out-end-over-the-next-clip-makes-a-crossfade', async () => {
    await hover(dragOut.first.id)
    await dragHandle(handle(clipEl(dragOut.first.id), 'Adjust fade out end'), pps * 0.5)
    const value = await settle(async () => (await crossfade(dragOut.second.id)).before !== null)
    data.dragOut = await crossfade(dragOut.second.id)

    // Dragged 0.5 s over B: the crossfade reaches 0.5 s past the border, with nothing before it (A had no fade-out of its own).
    return value && await hasCrossfade(dragOut.second.id, 0, 0.5) && overlayEl(dragOut.second.id) !== null
  })

  await scenario('crossfade-replaces-both-clips-own-fade-handles', async () => {
    await hover(dragOut.first.id)
    const first = handle(clipEl(dragOut.first.id), 'Adjust fade out')
    await hover(dragOut.second.id)
    const second = handle(clipEl(dragOut.second.id), 'Adjust fade in')

    return first === null && second === null && overlayEl(dragOut.second.id)?.querySelector('[aria-label^="Adjust crossfade start"]') !== null
  })

  await scenario('end-handle-drag-resizes-the-crossfade', async () => {
    await dragHandle(handle(overlayEl(dragOut.second.id), 'Adjust crossfade end'), pps * 0.5)
    await settle(async () => ((await crossfade(dragOut.second.id)).after ?? 0) > 0.7)
    data.resized = await crossfade(dragOut.second.id)

    return await hasCrossfade(dragOut.second.id, 0, 1)
  })

  await scenario('slope-handle-drag-changes-the-curve', async () => {
    const before = (await fadesOf(dragOut.second.id))?.fadeInCurve ?? 0
    await dragHandle(handle(overlayEl(dragOut.second.id), 'Adjust crossfade curve'), 0, -40)
    await sleep(200)
    const after = (await fadesOf(dragOut.second.id))?.fadeInCurve ?? 0
    data.curve = { before, after }

    return after !== before
  })

  await scenario('delete-on-a-crossfade-handle-removes-only-the-crossfade', async () => {
    const clipsBefore = (await rows(dragOut.track.id)).map((clip) => [clip.id, clip.startSec, clip.duration])
    const target = handle(overlayEl(dragOut.second.id), 'Adjust crossfade start')

    if (!target || !(await crossfade(dragOut.second.id)).after) return false

    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }))
    await settle(async () => (await crossfade(dragOut.second.id)).before === null)
    const clipsAfter = (await rows(dragOut.track.id)).map((clip) => [clip.id, clip.startSec, clip.duration])
    data.deleted = { fades: (await fadesOf(dragOut.second.id)) ?? null }

    return (await crossfade(dragOut.second.id)).before === null && JSON.stringify(clipsBefore) === JSON.stringify(clipsAfter) && overlayEl(dragOut.second.id) === null
  })

  await scenario('delete-is-one-undo-step', async () => {
    undo()
    const back = await settle(async () => (await crossfade(dragOut.second.id)).before !== null)
    data.afterUndoOfDelete = await crossfade(dragOut.second.id)

    return back && await hasCrossfade(dragOut.second.id, 0, 1)
  })

  await scenario('undo-is-one-step-and-redo-reapplies', async () => {
    // Drag, resize, curve and delete are four steps: three more undos reach the plain clips.
    undo(); await sleep(250)
    undo(); await sleep(250)
    undo(); await sleep(250)
    const plain = await settle(async () => (await crossfade(dragOut.second.id)).before === null)
    redo()
    const again = await settle(async () => (await crossfade(dragOut.second.id)).before !== null)

    return plain && again
  })

  await scenario('drag-fade-in-start-over-the-previous-clip-makes-a-crossfade', async () => {
    await hover(dragIn.second.id)
    await dragHandle(handle(clipEl(dragIn.second.id), 'Adjust fade in start'), -pps * 0.5)
    const made = await settle(async () => (await crossfade(dragIn.second.id)).before !== null)
    data.dragIn = await crossfade(dragIn.second.id)

    return made && await hasCrossfade(dragIn.second.id, 0.5, 0)
  })

  await scenario('a-fresh-repository-holds-the-crossfade', async () => {
    const fresh = createLocalTimelineRepository(project.id)
    const second = (await fresh.loadSnapshot()).clips.find((clip) => clip.id === dragIn.second.id)
    data.fresh = second?.fades ?? null

    return near(second?.fades?.crossfadeBeforeSec ?? Number.NaN, 0.5, 0.08)
  })

  // ---- the command ----
  await scenario('mac-shortcut-crossfades-the-selected-span', async () => {
    await selectRange(mac.track.id, 3.5, 4.5)
    await onPlatform('mac', async () => createFadeMac())
    await settle(async () => (await crossfade(mac.second.id)).before !== null)
    data.mac = await crossfade(mac.second.id)

    return await hasCrossfade(mac.second.id, 0.5, 0.5)
  })

  await scenario('windows-shortcut-crossfades-the-selected-span', async () => {
    await selectRange(windows.track.id, 3, 4.5)
    await onPlatform('windows', async () => createFadeWindows())
    await settle(async () => (await crossfade(windows.second.id)).before !== null)
    data.windows = await crossfade(windows.second.id)

    return await hasCrossfade(windows.second.id, 1, 0.5)
  })

  await scenario('range-over-a-clip-start-makes-a-plain-fade-in', async () => {
    await selectRange(single.id, 1.5, 2.5)
    await onPlatform('windows', async () => createFadeWindows())
    await settle(async () => ((await fadesOf(lone.id))?.fadeInSec ?? 0) > 0)
    const fades = await fadesOf(lone.id)
    data.plainFade = fades ?? null

    return near(fades?.fadeInSec ?? Number.NaN, 0.5, 0.08) && fades?.crossfadeBeforeSec === undefined
  })

  await scenario('delete-on-a-plain-fade-handle-resets-it-without-deleting-the-clip', async () => {
    await hover(lone.id)
    const target = handle(clipEl(lone.id), 'Adjust fade in end')

    if (!target) return false
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }))
    const reset = await settle(async () => ((await fadesOf(lone.id))?.fadeInSec ?? 1) === 0)
    undo()
    const restored = await settle(async () => near((await fadesOf(lone.id))?.fadeInSec ?? 0, 0.5, 0.08))

    return reset && restored && (await rows(single.id)).length === 1
  })

  await scenario('range-inside-one-clip-is-refused', async () => {
    const before = await fadesOf(bareFirst.id)
    await selectRange(bare.id, 3, 4)
    await onPlatform('windows', async () => createFadeWindows())
    await sleep(400)
    data.insideNotice = await dismissNotice()

    return JSON.stringify(await fadesOf(bareFirst.id)) === JSON.stringify(before)
  })

  await scenario('range-is-clamped-to-the-audio-beyond-the-edges', async () => {
    // B has no file before its start: a range reaching 1 s before the border crosses over only its 1 s after.
    await selectRange(limits.track.id, 3, 5)
    await onPlatform('windows', async () => createFadeWindows())
    await settle(async () => (await crossfade(limits.second.id)).before !== null)
    data.limits = await crossfade(limits.second.id)

    return await hasCrossfade(limits.second.id, 0, 1)
  })

  await scenario('clips-with-no-audio-beyond-their-edges-are-refused', async () => {
    const before = await fadesOf(bareSecond.id)
    await selectRange(bare.id, 4.5, 5.5)
    await onPlatform('windows', async () => createFadeWindows())
    await sleep(400)
    const fades = await fadesOf(bareSecond.id)
    data.bare = { before: before ?? null, after: fades ?? null, notice: await dismissNotice() }

    return JSON.stringify(fades) === JSON.stringify(before)
  })

  await scenario('moving-a-clip-away-deactivates-the-crossfade-and-undo-restores-it', async () => {
    await selectRange(moving.track.id, 3.5, 4.5)
    await onPlatform('windows', async () => createFadeWindows())
    await settle(async () => (await crossfade(moving.second.id)).before !== null)
    const created = overlayEl(moving.second.id) !== null
    // Moves the second clip along its title bar by 1 s, which leaves a gap after the first.
    const bar = clipEl(moving.second.id)?.querySelector<HTMLElement>('[data-clip-title-bar]')
    const box = bar?.getBoundingClientRect()

    if (!box) return false
    await drag({ x: box.left + 20, y: box.top + 8 }, { x: box.left + 20 + pps, y: box.top + 8 })
    const moved = await settle(async () => ((await stored(moving.second.id))?.startSec ?? 0) > 4.5)
    const gone = await settle(async () => overlayEl(moving.second.id) === null)
    undo()
    const restored = await settle(async () => near((await stored(moving.second.id))?.startSec ?? 0, 4, 0.01))
    const back = await settle(async () => overlayEl(moving.second.id) !== null)
    data.moving = { created, moved, gone, restored, back }

    return created && moved && gone && restored && back
  })

  await scenario('frozen-track-crossfade-is-refused', async () => {
    await selectRange(frozen.track.id, 3.5, 4.5)
    await onPlatform('windows', async () => createFadeWindows())
    await sleep(600)
    data.frozen = { fades: (await fadesOf(frozen.second.id)) ?? null, notice: await dismissNotice() }

    return (await crossfade(frozen.second.id)).before === null
  })

  results['stored-rows-never-overlap'] = overlapChecks > 10 && overlapping.length === 0
  data.overlap = { checks: overlapChecks, overlapping }
  Object.defineProperty(window, '__browserFixtureData', { value: data, configurable: true })
  Object.defineProperty(window, '__browserFixtureResults', { value: results, configurable: true })
}

main().catch((error) => {
  Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) })
})
