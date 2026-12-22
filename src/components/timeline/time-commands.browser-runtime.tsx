// Page side of the time commands E2E (driver: time-commands.browser.test.ts).
//
// The real Timeline over a seeded local project. A time selection is made with pointer events; every command is a key press, an Edit menu
// click or a lane context menu click. Outcomes are read from the stored project (a fresh repository, the stored locators and automation),
// so they are what a reload would load. Mac sends Cmd and Windows sends Ctrl, each under its own user agent.
//
// How the contract could fail, and the scenario that catches each
// - A command is missing from a menu, or its enabled state is wrong            -> edit-menu-states-and-click, lane-menu-states-and-click
// - Insert Silence does not open time on every track, locators or automation   -> insert-silence-{mac,windows}
// - Delete Time does not close the time on every track, or keeps what lay in it -> delete-time-{mac,windows}
// - Duplicate Time lands over what follows, or Cmd+Shift+D is a plain Duplicate -> duplicate-time-{mac,windows}
// - Cut Time / Copy Time / Paste Time do not carry the material or open time    -> cut-time-then-paste-time, copy-time-then-paste-time
// - A command acts with no time selection (Paste Time may: it pastes at the insert marker) -> time-commands-do-nothing-without-a-selection
// - A command takes more than one undo, or undo and redo do not round-trip      -> every scenario undoes and redoes
import '~/index.css'
import { render } from '@solidjs/web'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/solid-router'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { ColorModeProvider } from '@kobalte/core/color-mode'
import { automationTargetKey, type AutomationEnvelope, type JsonValue } from '@daw-browser/shared'
import Timeline from '~/components/Timeline'
import { AppPreferencesProvider } from '~/context/app-preferences'
import { MidiAccessProvider } from '~/context/midi-access'
import { defaultAppPreferences } from '~/lib/preferences/app-preferences'
import { convexApi, convexClient } from '~/lib/convex'
import { loadLocalAutomationEnvelopes, setLocalAutomationEnvelope } from '~/lib/local-automation'
import { createLocalProject } from '~/lib/local-project-db'
import { createProjectControlClient } from '~/lib/project-control-client'
import { commitProjectAction } from '~/lib/project-control-commit'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { drag, merge, near, onPlatform, round, sleep, type Span } from '~/components/timeline/time-selection-editing-rig'

type Platform = 'mac' | 'windows'

const results: Record<string, boolean> = {}
const data: Record<string, JsonValue> = {}
const midi = { wave: 'sine' as const, notes: [{ id: 'n', beat: 0, length: 2, pitch: 60, velocity: 1 }] }
const clipEl = (id: string) => document.querySelector<HTMLElement>('[data-timeline-clip-id="' + id + '"]')
const laneEl = (trackId: string) => document.querySelector<HTMLElement>('[data-timeline-track-lane="' + trackId + '"]')
const rangeRects = () => [...document.querySelectorAll<HTMLElement>('div[class*="bg-blue-400/12"]')].map((element) => element.getBoundingClientRect())

// A condition wait: the page is heavily loaded by other jobs, so the deadline is generous and the poll is short.
const until = async (check: () => boolean | Promise<boolean>, timeoutMs = 8_000) => {
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    if (await check()) return true
    await sleep(40)
  }

  return false
}

const press = (platform: Platform, name: string, shift = false) => window.dispatchEvent(new KeyboardEvent('keydown', {
  key: name.length === 1 && shift ? name.toUpperCase() : name, code: name.length === 1 ? 'Key' + name.toUpperCase() : name,
  metaKey: platform === 'mac', ctrlKey: platform === 'windows', shiftKey: shift, bubbles: true, cancelable: true, composed: true,
}))

const click = (element: Element | undefined) => {
  for (const type of ['pointerdown', 'pointerup', 'click']) element?.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerType: 'mouse', button: 0 }))
}

const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => (item.querySelector('span')?.textContent ?? item.textContent) === label)
const menuShortcut = (label: string) => menuItem(label)?.lastElementChild?.textContent ?? ''
const isDisabled = (item: HTMLElement | undefined) => item === undefined || item.hasAttribute('data-disabled') || item.getAttribute('aria-disabled') === 'true'
const timeCommands = ['Insert Silence', 'Delete Time', 'Cut Time', 'Copy Time', 'Duplicate Time', 'Paste Time']

const closeMenu = async () => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(() => document.querySelector('[role="menu"]') === null, 3_000)
}

const main = async () => {
  const project = await createLocalProject('Time commands ' + crypto.randomUUID())
  const repository = createLocalTimelineRepository(project.id)
  const control = createProjectControlClient({ projectId: project.id, convexClient, convexApi })
  const keys = await repository.createTrack({ name: 'Keys', kind: 'instrument' })
  const a = await repository.createClip({ trackId: keys.id, startSec: 2, duration: 4, name: 'Clip A', midi })
  await repository.createClip({ trackId: keys.id, startSec: 8, duration: 3, name: 'Clip B', midi })
  const other = await repository.createTrack({ name: 'Other', kind: 'instrument' })
  await repository.createClip({ trackId: other.id, startSec: 1, duration: 2, name: 'Clip C', midi })
  await repository.createClip({ trackId: other.id, startSec: 7, duration: 2, name: 'Clip D', midi })
  const target = { kind: 'track' as const, trackId: keys.id }

  const envelope: AutomationEnvelope = {
    id: 'keys-volume', projectId: project.id, target, targetKey: automationTargetKey(target, 'volume'), parameterId: 'volume', enabled: true, updatedAt: 1,
    points: [{ id: 'pIn', timeSec: 4, value: 0.3, interpolation: 'linear' }, { id: 'pOut', timeSec: 9, value: 0.8, interpolation: 'linear' }],
  }

  await setLocalAutomationEnvelope(project.id, envelope)

  for (const [id, timeSec] of [['L1', 1], ['L2', 4], ['L3', 9]] as const) {
    await commitProjectAction(control, project.id, () => ({ kind: 'locator.add', locator: { id, timeSec } }))
  }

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
  await until(() => clipEl(a.id) !== null && laneEl(other.id) !== null)
  await sleep(500)

  // Time <-> pixels from Clip A, which is 4 s wide, before anything is edited.
  const origin = clipEl(a.id)?.getBoundingClientRect()
  const pps = (origin?.width ?? 0) / 4
  const xOf = (sec: number) => (origin?.left ?? 0) + (sec - 2) * pps
  const secOf = (x: number) => 2 + (x - (origin?.left ?? 0)) / pps
  const laneY = (trackId: string) => (laneEl(trackId)?.getBoundingClientRect().top ?? 0) + 60

  const selected = (): Span | null => {
    const rect = rangeRects()[0]

    return rect ? { start: secOf(rect.left), end: secOf(rect.right) } : null
  }

  const clear = () => drag({ x: xOf(1.2), y: laneY(keys.id) }, { x: xOf(1.2), y: laneY(keys.id) })

  // A drag that starts inside the current selection moves it, so the selection is cleared first.
  const select = async (startSec: number, endSec: number) => {
    await clear()
    await drag({ x: xOf(startSec), y: laneY(keys.id) }, { x: xOf(endSec), y: laneY(keys.id) })
    const range = selected()
    const exact = range !== null && near(range.start, startSec) && near(range.end, endSec)

    if (!exact) data['select-' + Object.keys(data).length] = { wanted: [startSec, endSec], range, rects: rangeRects().length, menus: document.querySelectorAll('[role="menu"]').length, dialog: document.querySelector('[role="dialog"], [role="alertdialog"]')?.textContent ?? '' }

    return exact
  }

  // Everything a time command may touch, as stored.
  const state = async () => {
    const snapshot = await createLocalTimelineRepository(project.id).loadSnapshot()
    const coverage = (trackId: string) => merge(snapshot.clips.filter((clip) => clip.trackId === trackId).map((clip) => ({ start: clip.startSec, end: clip.startSec + clip.duration }))).map((span) => [round(span.start), round(span.end)])
    const stored = (await loadLocalAutomationEnvelopes(project.id)).find((entry) => entry.targetKey === envelope.targetKey)

    return {
      keys: coverage(keys.id), other: coverage(other.id), clips: snapshot.clips.length,
      locators: (await control.snapshotV2()).locators.map((locator) => [locator.id, round(locator.timeSec)]).sort(),
      points: Object.fromEntries((stored?.points ?? []).filter((point) => point.id.startsWith('p')).map((point) => [point.id, round(point.timeSec)])),
    }
  }

  type State = Awaited<ReturnType<typeof state>>

  const key = (value: State) => JSON.stringify(value)

  const seeded = await state()

  const reaches = async (wanted: State) => {
    const landed = await until(async () => key(await state()) === key(wanted))
    await sleep(100)
    const got = await state()

    if (!landed || key(got) !== key(wanted)) data['mismatch-' + Object.keys(data).length] = { got, wanted }

    return landed && key(got) === key(wanted)
  }

  const scenario = async (name: string, run: () => Promise<boolean>) => {
    const started = Date.now()

    try {
      results[name] = await run()
      data['ms-' + name] = Date.now() - started
    } catch (error) {
      results[name] = false
      data[name + '-error'] = String(error instanceof Error ? error.stack : error)
    }
  }

  const keyed = (platform: Platform, name: string, shift = false) => onPlatform(platform, async () => press(platform, name, shift))
  const undo = (platform: Platform) => keyed(platform, 'z')
  const redo = (platform: Platform) => keyed(platform, 'z', true)

  // Insert Silence, Delete Time and Duplicate Time on the selection 3..5, as the seed lays it out.
  const inserted: State = { ...seeded, clips: seeded.clips + 1, keys: [[2, 3], [5, 8], [10, 13]], other: [[1, 3], [9, 11]], locators: [['L1', 1], ['L2', 6], ['L3', 11]], points: { pIn: 6, pOut: 11 } }
  const deleted: State = { ...seeded, clips: seeded.clips + 1, keys: [[2, 4], [6, 9]], other: [[1, 3], [5, 7]], locators: [['L1', 1], ['L3', 7]], points: { pOut: 7 } }
  const duplicated: State = { ...seeded, keys: [[2, 8], [10, 13]], other: [[1, 3], [9, 11]], clips: seeded.clips + 2, locators: [['L1', 1], ['L2', 4], ['L3', 11]], points: { pIn: 4, 'pIn:paste:5': 6, pOut: 11 } }

  // The edit is one undo step and one redo step: undo returns the seed, redo the edit, and the last undo the seed again.
  const oneStep = async (platform: Platform, edited: State) => {
    await undo(platform)
    const undone = await reaches(seeded)
    await redo(platform)
    const redone = await reaches(edited)
    await undo(platform)
    const restored = await reaches(seeded)
    data['one-step-' + Object.keys(data).length] = { undone, redone, restored }

    return undone && redone && restored
  }

  const openMenu = async (trigger: string) => {
    click(menuItem(trigger))

    return until(() => menuItem('Delete Time') !== undefined || document.querySelector('[role="menu"]') !== null)
  }

  // 0: the menus, before any clipboard exists.
  await scenario('edit-menu-states-and-click', async () => {
    await clear()
    const opened = await openMenu('Edit')
    const idle = timeCommands.map((label) => isDisabled(menuItem(label)))
    await closeMenu()

    if (!await select(3, 5)) return false
    await openMenu('Edit')
    const ranged = timeCommands.map((label) => isDisabled(menuItem(label)))
    data.editMenu = { opened, idle, ranged, shortcuts: timeCommands.map((label) => menuItem(label)?.textContent ?? '') }
    click(menuItem('Delete Time'))
    const landed = await reaches(deleted)
    await undo('mac')

    return opened && idle.every(Boolean) && ranged.slice(0, 5).every((state) => !state) && ranged[5] === true && landed && await reaches(seeded)
  })

  for (const platform of ['mac', 'windows'] as const) {
    await scenario('insert-silence-' + platform, async () => {
      if (!await select(3, 5)) return false
      await keyed(platform, 'i')

      return await reaches(inserted) && await oneStep(platform, inserted)
    })

    await scenario('delete-time-' + platform, async () => {
      if (!await select(3, 5)) return false
      await keyed(platform, 'Delete', true)
      const landed = await reaches(deleted)
      data['delete-landed-' + platform] = landed

      return landed && await oneStep(platform, deleted)
    })

    await scenario('duplicate-time-' + platform, async () => {
      if (!await select(3, 5)) return false
      await keyed(platform, 'd', true)
      const landed = await reaches(duplicated)
      const copy = selected()
      data['duplicate-selection-' + platform] = copy

      return landed && copy !== null && near(copy.start, 5) && near(copy.end, 7) && await oneStep(platform, duplicated)
    })
  }

  await scenario('cut-time-then-paste-time', async () => {
    if (!await select(3, 5)) return false
    await keyed('mac', 'x', true)

    if (!await reaches(deleted)) return false
    const pasted: State = { ...deleted, keys: [[2, 4], [6, 11]], clips: deleted.clips + 2, locators: [['L1', 1], ['L3', 7]], points: { pOut: 7, 'pIn:paste:8': 9 } }

    // Away from the edge of the span: a point exactly at the insert becomes the boundary points of the move.
    if (!await select(8, 9)) return false
    await keyed('mac', 'v', true)
    const landed = await reaches(pasted)
    await undo('mac')
    const pasteUndone = await reaches(deleted)
    await undo('mac')
    const cutUndone = await reaches(seeded)
    await redo('mac')
    await redo('mac')

    return landed && pasteUndone && cutUndone && await reaches(pasted) && (await undo('mac'), await undo('mac'), await reaches(seeded))
  })

  await scenario('copy-time-then-paste-time', async () => {
    if (!await select(3, 5)) return false
    await keyed('windows', 'c', true)
    await sleep(400)

    if (!await reaches(seeded)) return false
    const pasted: State = { ...seeded, keys: [[2, 8], [10, 13]], other: [[1, 3], [9, 11]], clips: seeded.clips + 1, locators: [['L1', 1], ['L2', 4], ['L3', 11]], points: { pIn: 4, 'pIn:paste:6': 7, pOut: 11 } }

    if (!await select(6, 7)) return false
    await keyed('windows', 'v', true)

    return await reaches(pasted) && await oneStep('windows', pasted)
  })

  await scenario('lane-menu-states-and-click', async () => {
    if (!await select(3, 5)) return false
    laneEl(keys.id)?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: xOf(4), clientY: laneY(keys.id) }))
    const opened = await until(() => menuItem('Duplicate Time') !== undefined)
    const states = timeCommands.map((label) => isDisabled(menuItem(label)))
    data.laneMenu = { opened, states }
    click(menuItem('Duplicate Time'))
    const landed = await reaches(duplicated)

    return opened && states.every((state) => !state) && landed && await oneStep('mac', duplicated)
  })

  await scenario('context-menu-shortcuts-use-platform-names', async () => {
    const shortcuts: Record<string, string> = {}

    for (const platform of ['mac', 'windows'] as const) {
      const opened = await onPlatform(platform, async () => {
        clipEl(a.id)?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: xOf(3), clientY: laneY(keys.id) }))
        const clipOpened = await until(() => menuItem('Rename') !== undefined)
        shortcuts[platform + '-clip-rename'] = menuShortcut('Rename')
        shortcuts[platform + '-clip-delete'] = menuShortcut('Delete')
        await closeMenu()

        laneEl(keys.id)?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: xOf(4), clientY: laneY(keys.id) }))
        const laneOpened = await until(() => menuItem('Cut Time') !== undefined)
        shortcuts[platform + '-lane-cut-time'] = menuShortcut('Cut Time')
        shortcuts[platform + '-lane-delete-time'] = menuShortcut('Delete Time')
        await closeMenu()

        return clipOpened && laneOpened
      })

      shortcuts[platform + '-menus-opened'] = String(opened)
    }

    data.contextMenuShortcuts = shortcuts

    return shortcuts['mac-clip-rename'] === '⌘R' &&
      shortcuts['mac-clip-delete'] === '⌫' &&
      shortcuts['mac-lane-cut-time'] === '⇧⌘X' &&
      shortcuts['mac-lane-delete-time'] === '⇧⌘⌫' &&
      shortcuts['windows-clip-rename'] === 'Ctrl+R' &&
      shortcuts['windows-clip-delete'] === 'Backspace' &&
      shortcuts['windows-lane-cut-time'] === 'Ctrl+Shift+X' &&
      shortcuts['windows-lane-delete-time'] === 'Ctrl+Shift+Backspace'
  })

  await scenario('time-commands-do-nothing-without-a-selection', async () => {
    await clear()

    for (const [name, shift] of [['i', false], ['Delete', true], ['x', true], ['d', true]] as const) await keyed('mac', name, shift)
    await sleep(1_000)

    return await reaches(seeded)
  })

  Object.defineProperty(window, '__browserFixtureData', { value: data, configurable: true })
  Object.defineProperty(window, '__browserFixtureResults', { value: results, configurable: true })
}

main().catch((error) => {
  Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) })
})
