// Page side of the clip drag and scroll E2E (driver: clip-drag-and-scroll.browser.test.ts).
//
// The real Timeline mounts over a seeded local project. Clips are elements over one shared canvas, and a dragged clip keeps its
// element in the lane it came from until the drop, so what the user sees, the stored project and the accessible names could part.
//
// How that could fail, and the scenario that catches each
// - The dragged clip loses its element, its place or its picture over another lane   -> a-clip-dragged-to-another-lane-keeps-its-element
// - Its accessible name still tells the old track and bar                            -> a-clip-dragged-to-another-lane-keeps-its-element
// - A copy moves the original, or the ghost stays after the drop                     -> a-copy-drag-leaves-the-original
// - Only one of several dragged clips moves, or they end on one lane                 -> several-clips-move-together
// - Another user's edit during the drag ends it or does not show, or a refused drop
//   leaves the clip where it was dropped (shared project, which refuses every save)  -> an-edit-by-another-user-shows-during-a-drag
// - A clip another user deletes while it is dragged stays on screen                  -> a-clip-deleted-by-another-user-during-its-drag-is-gone
// - After a drop on a clip, or its undo, a reload shows something else               -> a-reload-shows-the-replaced-clip, a-reload-shows-the-undone-drop
// - Keyboard navigation or focus reaches a clip that is out of view and not drawn    -> keyboard-navigation-shows-a-far-clip, focus-scrolls-a-clip-into-view
// - Clips have no role, name or pressed state, or more than one is in the tab order  -> clips-are-named-and-one-is-in-the-tab-order
// - The canvas keeps the colours of the old theme                                    -> a-theme-change-repaints-the-canvas
import '~/index.css'
import { createMemo, createRoot, createSignal } from 'solid-js'
import { render } from '@solidjs/web'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/solid-router'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { ColorModeProvider } from '@kobalte/core/color-mode'
import type { JsonValue } from '@daw-browser/shared'
import Timeline from '~/components/Timeline'
import { AppPreferencesProvider, useAppPreferences } from '~/context/app-preferences'
import { MidiAccessProvider } from '~/context/midi-access'
import { defaultAppPreferences } from '~/lib/preferences/app-preferences'
import { createLocalProject } from '~/lib/local-project-db'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { copyModifiers, drag, key, pointer, round, settle, sleep, type Modifiers, type Point } from '~/components/timeline/time-selection-editing-rig'
import { clipCanvasPixels, clipPaintedShare } from '~/test-support/clip-canvas-pixels'

const results: Record<string, boolean> = {}
const data: Record<string, JsonValue> = {}
const midi = { wave: 'sine' as const, notes: [{ id: 'n', beat: 0, length: 2, pitch: 60, velocity: 1 }] }
const clipEl = (id: string) => document.querySelector<HTMLElement>('[data-timeline-clip-id="' + id + '"]')
const laneEl = (trackId: string) => document.querySelector<HTMLElement>('[data-timeline-track-lane="' + trackId + '"]')
const ghosts = () => document.querySelectorAll('[data-timeline-clip-id^="__dup_preview:"]').length
const scroller = () => document.querySelector<HTMLElement>('[data-timeline-scroll-viewport="1"]')
const arrow = (name: 'ArrowLeft' | 'ArrowRight') => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: name, code: name, altKey: true, bubbles: true, cancelable: true, composed: true }))

const inView = (id: string) => {
  const clip = clipEl(id)?.getBoundingClientRect()
  const view = scroller()?.getBoundingClientRect()

  return !!clip && !!view && clip.left < view.right - 20 && clip.right > view.left + 20
}

// The colours of a clip's painted canvas pixels, as one value.
const paint = (id: string) => {
  const pixels = clipCanvasPixels(id)?.data
  const colors = new Set<string>()

  if (pixels) for (let index = 0; index < pixels.length; index += 4) if (pixels[index + 3] === 255) colors.add([pixels[index], pixels[index + 1], pixels[index + 2]].join())

  return [...colors].sort().join(' ')
}

const main = async () => {
  const project = await createLocalProject('Clip drag and scroll ' + crypto.randomUUID())
  const repository = createLocalTimelineRepository(project.id)
  const one = await repository.createTrack({ name: 'One', kind: 'instrument' })
  const oneA = await repository.createClip({ trackId: one.id, startSec: 1, duration: 2, name: 'One A', midi })
  await repository.createClip({ trackId: one.id, startSec: 8, duration: 1, name: 'One B', midi })
  const two = await repository.createTrack({ name: 'Two', kind: 'instrument' })
  const twoA = await repository.createClip({ trackId: two.id, startSec: 1, duration: 2, name: 'Two A', midi })
  const three = await repository.createTrack({ name: 'Three', kind: 'instrument' })
  await repository.createClip({ trackId: three.id, startSec: 6, duration: 2, name: 'Three A', midi })
  const four = await repository.createTrack({ name: 'Four', kind: 'instrument' })
  const five = await repository.createTrack({ name: 'Five', kind: 'instrument' })
  const fiveA = await repository.createClip({ trackId: five.id, startSec: 1, duration: 2, name: 'Five A', color: 'clip-midi', midi })
  const far = await repository.createClip({ trackId: five.id, startSec: 60, duration: 2, name: 'Far', midi })
  const everyTrack = [one.id, two.id, three.id, four.id, five.id]

  history.replaceState(null, '', '?timeline&projectId=' + project.id)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['session'], null)
  let preferences: ReturnType<typeof useAppPreferences> | undefined

  const PreferencesProbe = () => {
    preferences = useAppPreferences()

    return null
  }

  const route = createRootRoute({
    component: () => <QueryClientProvider client={client}>
      <ColorModeProvider>
        <AppPreferencesProvider initialPreferences={defaultAppPreferences}>
          <PreferencesProbe />
          <MidiAccessProvider>
            <Timeline bootstrapIfEmpty={false} dashboardEnabled={false} dashboardView={() => null} setDashboardParam={() => {}} />
          </MidiAccessProvider>
        </AppPreferencesProvider>
      </ColorModeProvider>
    </QueryClientProvider>,
  })

  const mount = () => render(() => <RouterProvider router={createRouter({ routeTree: route, history: createMemoryHistory({ initialEntries: ['/'] }) })} />, document.body)

  const ready = async () => {
    await settle(() => clipEl(fiveA.id) !== null && clipPaintedShare(fiveA.id) > 0)
    await sleep(500)
  }

  let unmount = mount()
  await ready()

  const reload = async () => {
    unmount()
    unmount = mount()
    await ready()
  }

  // Time <-> pixels from Five A, which no scenario moves.
  const origin = clipEl(fiveA.id)?.getBoundingClientRect()
  const pps = (origin?.width ?? 0) / 2
  const xOf = (sec: number) => (origin?.left ?? 0) + (sec - 1) * pps

  // Apart from the press before it, which would make the next one a double tap.
  const title = async (id: string): Promise<Point> => {
    await sleep(750)
    const box = clipEl(id)?.getBoundingClientRect()

    return { x: (box?.left ?? 0) + (box?.width ?? 0) / 2, y: (box?.top ?? 0) + 8 }
  }

  // A drag that stays down at its end, so a scenario can look at it before the release.
  const hold = async (from: Point, to: Point, modifiers: Modifiers, check: () => Promise<boolean>) => {
    pointer(document.elementFromPoint(from.x, from.y) ?? document.body, 'pointerdown', from.x, from.y, modifiers)

    for (let step = 1; step <= 6; step++) {
      pointer(window, 'pointermove', from.x + (to.x - from.x) * step / 6, from.y + (to.y - from.y) * step / 6, modifiers)
      await sleep(30)
    }

    await sleep(120)
    const seen = await check()
    pointer(window, 'pointerup', to.x, to.y, modifiers)
    await sleep(200)

    return seen
  }

  const clickClip = async (id: string, modifiers: Modifiers = {}) => {
    const at = await title(id)
    await drag(at, at, modifiers)
  }

  const to = (from: Point, seconds: number, laneFrom: string, laneTo: string): Point => ({ x: from.x + seconds * pps, y: from.y + (laneEl(laneTo)?.getBoundingClientRect().top ?? 0) - (laneEl(laneFrom)?.getBoundingClientRect().top ?? 0) })

  const spans = async (trackId: string) => (await repository.loadSnapshot()).clips
    .filter((clip) => clip.trackId === trackId)
    .sort((a, b) => a.startSec - b.startSec)
    .map((clip) => `${clip.name} ${round(clip.startSec)}+${round(clip.duration)}`)

  const world = async () => JSON.stringify(await Promise.all(everyTrack.map(spans)))
  const worldIs = (expected: string) => settle(async () => (await world()) === expected)
  const seed = await world()

  const undoToSeed = async () => {
    key('z')

    return worldIs(seed)
  }

  const shownAt = (id: string, sec: number, trackId: string) => {
    const box = clipEl(id)?.getBoundingClientRect()
    const lane = laneEl(trackId)?.getBoundingClientRect()

    return !!box && !!lane && Math.abs(box.left - xOf(sec)) < 2 && box.top >= lane.top - 2 && box.bottom <= lane.bottom + 2 && clipPaintedShare(id) > 0
  }

  // What is on screen is what is stored: every stored clip near the start has one painted element in its lane.
  const screenIsStored = () => settle(async () => {
    const stored = (await repository.loadSnapshot()).clips.filter((clip) => clip.startSec < 10)
    const shown = [...document.querySelectorAll<HTMLElement>('[data-timeline-clip-id]')].filter((element) => element.getBoundingClientRect().left < xOf(10))

    return shown.length === stored.length && stored.every((clip) => shownAt(clip.id, clip.startSec, clip.trackId))
  })

  const scenario = async (name: string, run: () => Promise<Record<string, boolean>>) => {
    try {
      const parts = await run()
      data[name] = parts
      results[name] = !Object.values(parts).includes(false)
    } catch (error) {
      results[name] = false
      data[name] = String(error instanceof Error ? error.stack : error)
    }
  }

  await scenario('clips-are-named-and-one-is-in-the-tab-order', async () => {
    await clickClip(oneA.id)
    const clips = [...document.querySelectorAll<HTMLElement>('[data-timeline-clip-id]')]

    return {
      role: clips.length >= 4 && clips.every((clip) => clip.getAttribute('role') === 'button'),
      name: clipEl(oneA.id)?.getAttribute('aria-label') === 'One A, One, bar 1',
      pressed: clips.every((clip) => clip.getAttribute('aria-pressed') === String(clip === clipEl(oneA.id))),
      oneTabStop: clips.filter((clip) => clip.tabIndex === 0).length === 1 && clipEl(oneA.id)?.tabIndex === 0,
    }
  })

  await scenario('a-clip-dragged-to-another-lane-keeps-its-element', async () => {
    const element = clipEl(oneA.id)
    element?.focus()
    const from = await title(oneA.id)
    const parts: Record<string, boolean> = {}
    parts.held = await hold(from, to(from, 4, one.id, four.id), {}, async () => {
      parts.sameElement = clipEl(oneA.id) === element
      parts.focused = document.activeElement === element
      parts.name = element?.getAttribute('aria-label') === 'One A, Four, bar 3'

      return shownAt(oneA.id, 5, four.id)
    })
    parts.stored = await worldIs(seed.replace('"One A 1+2",', '').replace('[],["Five', '["One A 5+2"],["Five'))
    parts.screen = await screenIsStored()
    parts.nameAfter = clipEl(oneA.id)?.getAttribute('aria-label') === 'One A, Four, bar 3'
    parts.oneUndo = await undoToSeed()
    parts.screenAfterUndo = await screenIsStored()

    return parts
  })

  await scenario('a-copy-drag-leaves-the-original', async () => {
    const from = await title(oneA.id)
    const parts: Record<string, boolean> = {}
    parts.held = await hold(from, to(from, 4, one.id, four.id), copyModifiers, async () => ghosts() === 1 && shownAt(oneA.id, 1, one.id))
    parts.stored = await worldIs(seed.replace('[],["Five', '["One A 5+2"],["Five'))
    parts.ghostGone = ghosts() === 0
    parts.screen = await screenIsStored()
    parts.oneUndo = await undoToSeed()
    parts.screenAfterUndo = await screenIsStored()

    return parts
  })

  await scenario('several-clips-move-together', async () => {
    await clickClip(oneA.id)
    await clickClip(twoA.id, { shiftKey: true })
    const from = await title(oneA.id)
    const parts: Record<string, boolean> = {}
    parts.held = await hold(from, to(from, 2, one.id, two.id), {}, async () => shownAt(oneA.id, 3, two.id) && shownAt(twoA.id, 3, three.id))
    parts.stored = await worldIs(JSON.stringify([['One B 8+1'], ['One A 3+2'], ['Two A 3+2', 'Three A 6+2'], [], ['Five A 1+2', 'Far 60+2']]))
    parts.screen = await screenIsStored()
    parts.oneUndo = await undoToSeed()
    parts.screenAfterUndo = await screenIsStored()

    return parts
  })

  await scenario('a-reload-shows-the-undone-drop', async () => {
    const from = await title(oneA.id)
    await hold(from, to(from, 5.5, one.id, three.id), {}, async () => true)
    await settle(async () => (await world()) !== seed)
    const undone = await undoToSeed()
    await reload()

    return { undone, stored: (await world()) === seed, screen: await screenIsStored() }
  })

  await scenario('a-reload-shows-the-replaced-clip', async () => {
    const from = await title(oneA.id)
    await hold(from, to(from, 4, one.id, three.id), {}, async () => true)
    const replaced = await worldIs(JSON.stringify([['One B 8+1'], ['Two A 1+2'], ['One A 5+2', 'Three A 7+1'], [], ['Five A 1+2', 'Far 60+2']]))
    const screen = await screenIsStored()
    const oneUndo = await undoToSeed()
    key('z', true)
    const redone = await settle(async () => (await world()) !== seed)
    await reload()
    const reloaded = await screenIsStored()
    await repository.moveClips([{ clipId: oneA.id, trackId: one.id, startSec: 1 }])

    return { replaced, screen, oneUndo, redone, reloaded }
  })

  await scenario('keyboard-navigation-shows-a-far-clip', async () => {
    await clickClip(fiveA.id)
    arrow('ArrowRight')
    const shown = await settle(() => inView(far.id) && clipPaintedShare(far.id) > 0)
    const selected = clipEl(far.id)?.getAttribute('aria-pressed') === 'true' && clipEl(far.id)?.tabIndex === 0
    arrow('ArrowLeft')
    const back = await settle(() => inView(fiveA.id) && clipPaintedShare(fiveA.id) > 0)

    return { shown, selected, back }
  })

  await scenario('focus-scrolls-a-clip-into-view', async () => {
    const view = scroller()

    if (!view) throw new Error('The timeline has no scroll view')
    // The clip starts 100 px right of the view: it has an element there, and the browser scrolls to what gets the focus.
    view.scrollLeft = 60 * pps - view.clientWidth - 100
    const mounted = await settle(() => clipEl(far.id) !== null && !inView(far.id))
    clipEl(far.id)?.focus()
    const shown = await settle(() => inView(far.id) && clipPaintedShare(far.id) > 0)
    view.scrollLeft = 0
    const back = await settle(() => shownAt(fiveA.id, 1, five.id))

    return { mounted, shown, back }
  })

  await scenario('a-theme-change-repaints-the-canvas', async () => {
    preferences?.appearance.setThemeId('catppuccin')
    await sleep(500)
    const first = paint(fiveA.id)
    preferences?.appearance.setThemeId('tokyonight')
    await sleep(500)
    const second = paint(fiveA.id)
    await reload()
    preferences?.appearance.setThemeId('tokyonight')
    await sleep(500)

    return { painted: first !== '' && second !== '', changed: first !== second, sameAsAFreshLoad: paint(fiveA.id) === second }
  })

  // A shared project: its rows come from the server, so an edit by another user arrives while the pointer is down.
  unmount()
  const cloudTrack = (id: string, index: number) => ({ _id: id, _creationTime: 1, projectId: 'shared', index, name: id, kind: 'instrument', volume: 0.8, pan: 0, muted: false, soloed: false, lockedBy: null, channelRole: 'track', sends: [] })
  const cloudClip = (id: string, trackId: string, startSec: number, name = id) => ({ _id: id, _creationTime: 1, projectId: 'shared', trackId, startSec, duration: 2, name, color: '#22c55e', midi })
  const [cloudClips, setCloudClips] = createSignal([cloudClip('mine', 'Top', 1), cloudClip('theirs', 'Middle', 6)])

  const view = createRoot(() => createMemo(() => ({
    project: { projectId: 'shared', name: 'Shared', revision: 1, tempoBpm: 120, timeSignatureNumerator: 4, timeSignatureDenominator: 4, loopEnabled: false, loopStartSec: 0, loopEndSec: 0, updatedAt: 1 },
    tracks: [cloudTrack('Top', 0), cloudTrack('Middle', 1), cloudTrack('Bottom', 2)],
    clips: cloudClips(),
    mixerSettings: { masterVolume: 1 }, automationEnvelopes: [], effects: [], sidechainRoutes: [], midiMappings: [], trackFreezes: [],
  })))

  Object.defineProperty(window, '__convexFixture', { value: {
    'timeline:fullViewAuthed': view,
    'timeline:fullView': view,
    'projectAccess:roleForUser': () => 'owner',
    'effects:listByRoom': () => [],
    'ownerships:listOwnedTrackIds': () => ['Top', 'Middle', 'Bottom'],
    'ownerships:listOwnedClipIds': () => ['mine', 'theirs'],
  } })
  client.setQueryData(['session'], { user: { id: 'user-1' }, session: {} })
  history.replaceState(null, '', '?timeline&projectId=shared')
  unmount = mount()
  await settle(() => clipEl('mine') !== null && clipPaintedShare('mine') > 0)
  await sleep(500)

  await scenario('an-edit-by-another-user-shows-during-a-drag', async () => {
    const element = clipEl('mine')
    const from = await title('mine')
    const parts: Record<string, boolean> = {}
    parts.start = shownAt('mine', 1, 'Top')
    parts.held = await hold(from, to(from, 4, 'Top', 'Bottom'), {}, async () => {
      setCloudClips([cloudClip('mine', 'Top', 1, 'Renamed'), cloudClip('theirs', 'Middle', 2), cloudClip('new', 'Top', 7)])
      parts.otherMoved = await settle(() => shownAt('theirs', 2, 'Middle'))
      parts.newShown = await settle(() => shownAt('new', 7, 'Top'))
      parts.nameShown = clipEl('mine')?.textContent?.includes('Renamed') === true
      parts.sameElement = clipEl('mine') === element

      return shownAt('mine', 5, 'Bottom')
    })
    // The fixture's server refuses every write, so the clip goes back to what the server has.
    parts.refusedDropReturns = await settle(() => shownAt('mine', 1, 'Top'))

    return parts
  })

  await scenario('a-clip-deleted-by-another-user-during-its-drag-is-gone', async () => {
    const from = await title('mine')
    const parts: Record<string, boolean> = {}
    parts.goneWhileHeld = await hold(from, to(from, 4, 'Top', 'Bottom'), {}, async () => {
      setCloudClips([cloudClip('theirs', 'Middle', 2)])

      return settle(() => clipEl('mine') === null)
    })
    await sleep(500)
    parts.goneAfter = clipEl('mine') === null
    parts.othersStay = shownAt('theirs', 2, 'Middle')
    const again = await title('theirs')
    parts.dragsAgain = await hold(again, to(again, 2, 'Middle', 'Top'), {}, async () => shownAt('theirs', 4, 'Top'))

    return parts
  })

  Object.defineProperty(window, '__browserFixtureData', { value: data, configurable: true })
  Object.defineProperty(window, '__browserFixtureResults', { value: results, configurable: true })
}

main().catch((error) => {
  Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) })
})
