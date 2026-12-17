// Page side of the time-selection editing E2E (driver: time-selection-editing.browser.test.ts).
//
// The real Timeline mounts over a seeded local project; the range is selected with pointer events at screen coordinates and
// every edit is a key press, so the keyboard handler, the clip actions, project control and undo run as they do for a person.
// Outcomes are read back from the local timeline repository, not from the DOM.
//
// How the contract could fail, and the scenario that catches each
// - Cut leaves the material or copies nothing         -> cut-range-middle-of-clip-leaves-two-clips-and-a-gap, cut-then-paste-restores-the-material-at-the-marker
// - Cut ignores the tracks of the range or its gaps   -> cut-range-over-several-tracks-with-a-gap
// - Cut leaves automation behind or drops it          -> cut-range-includes-automation
// - Cut ignores selected clips / deletes a track      -> cut-selected-clips-with-no-range, cut-with-only-a-track-selected-does-nothing
// - Cut takes more than one undo                      -> cut-is-one-undo-step
// - A refused cut empties the clipboard               -> cut-on-a-frozen-track-is-refused-and-clipboard-keeps-previous-content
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
import { createLocalAsset } from '~/lib/local-assets'
import { loadLocalAutomationEnvelopes, setLocalAutomationEnvelope } from '~/lib/local-automation'
import { setLocalTrackFreeze } from '~/lib/freeze/local-track-freeze-store'
import { createLocalProject } from '~/lib/local-project-db'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { bodySec, freezeOf, freezeWav, rate, renderedBpm, tailSec } from '~/components/timeline/track-freeze-rig'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// The fixture waits for the page to settle; the product code under test never polls.
const settle = async (check: () => boolean | Promise<boolean>) => {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await check()) return true
    await sleep(25)
  }

  return false
}

const results: Record<string, boolean> = {}
const data: Record<string, JsonValue> = {}
const midi = { wave: 'sine' as const, notes: [{ id: 'n', beat: 0, length: 2, pitch: 60, velocity: 1 }] }
const fades = { fadeInSec: 0.3, fadeOutSec: 0.4, fadeInCurve: 0, fadeOutCurve: 0 }
const tolerance = 0.06

HTMLElement.prototype.setPointerCapture = () => undefined

type Point = { x: number; y: number }

type Span = { start: number; end: number }

const pointer = (target: EventTarget, type: string, x: number, y: number) => target.dispatchEvent(new PointerEvent(type, {
  bubbles: true, cancelable: true, composed: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, isPrimary: true, pointerId: 1,
  pointerType: 'mouse', clientX: x, clientY: y,
}))

const drag = async (from: Point, to: Point) => {
  pointer(document.elementFromPoint(from.x, from.y) ?? document.body, 'pointerdown', from.x, from.y)

  for (let step = 1; step <= 6; step++) {
    pointer(window, 'pointermove', from.x + (to.x - from.x) * step / 6, from.y + (to.y - from.y) * step / 6)
    await sleep(30)
  }

  pointer(window, 'pointerup', to.x, to.y)
  await sleep(150)
}

const key = (letter: string) => window.dispatchEvent(new KeyboardEvent('keydown', {
  key: letter, code: 'Key' + letter.toUpperCase(), metaKey: true, ctrlKey: true, bubbles: true, cancelable: true, composed: true,
}))

const clipEl = (id: string) => document.querySelector<HTMLElement>('[data-timeline-clip-id="' + id + '"]')
const laneEl = (trackId: string) => document.querySelector<HTMLElement>('[data-timeline-track-lane="' + trackId + '"]')
const rangeRects = () => [...document.querySelectorAll<HTMLElement>('div[class*="bg-blue-400/12"]')].map((element) => element.getBoundingClientRect())
const dialogText = () => document.querySelector('[role="dialog"], [role="alertdialog"]')?.textContent ?? ''
const near = (a: number, b: number) => Math.abs(a - b) <= tolerance
const round = (value: number) => Math.round(value * 1000) / 1000

const merge = (spans: Span[]) => spans.slice().sort((a, b) => a.start - b.start).reduce<Span[]>((merged, span) => {
  const last = merged[merged.length - 1]

  if (last && span.start <= last.end + 0.01) last.end = Math.max(last.end, span.end)
  else merged.push({ ...span })

  return merged
}, [])

const sameSpans = (a: Span[], b: Span[]) => a.length === b.length && a.every((span, index) => near(span.start, b[index]?.start ?? Number.NaN) && near(span.end, b[index]?.end ?? Number.NaN))

const main = async () => {
  const project = await createLocalProject('Time selection editing ' + crypto.randomUUID())
  const repository = createLocalTimelineRepository(project.id)
  const keys = await repository.createTrack({ name: 'Keys', kind: 'instrument' })
  const a = await repository.createClip({ trackId: keys.id, startSec: 2, duration: 4, name: 'Clip A', midi })
  await repository.createClip({ trackId: keys.id, startSec: 8, duration: 3, name: 'Clip B', midi })
  const audioTrack = await repository.createTrack({ name: 'Audio', kind: 'audio' })
  const asset = await createLocalAsset({ projectId: project.id, file: freezeWav(), metadata: { sourceKind: 'upload', durationSec: bodySec + tailSec, sampleRate: rate, channelCount: 2 } })

  const audio = await repository.createClip({
    trackId: audioTrack.id, startSec: 2, duration: 2, name: 'Audio clip', sourceAssetId: asset.id, sourceKind: 'upload',
    sourceDurationSec: bodySec + tailSec, sourceSampleRate: rate, sourceChannelCount: 2, fades,
  })

  const gap = await repository.createTrack({ name: 'Gap', kind: 'instrument' })
  await repository.createClip({ trackId: gap.id, startSec: 1, duration: 2, name: 'Gap 1', midi })
  await repository.createClip({ trackId: gap.id, startSec: 7, duration: 2, name: 'Gap 2', midi })
  const frozenTrack = await repository.createTrack({ name: 'Frozen', kind: 'instrument' })
  await repository.createClip({ trackId: frozenTrack.id, startSec: 2, duration: 4, name: 'Frozen clip', midi })
  const freezeAsset = await createLocalAsset({ projectId: project.id, file: freezeWav(), metadata: { sourceKind: 'freeze', durationSec: bodySec + tailSec, sampleRate: rate, channelCount: 2 } })
  // The freeze names another clip as its window, so a range delete that reshapes this clip is refused.
  await setLocalTrackFreeze(project.id, freezeOf(frozenTrack.id, freezeAsset.id, renderedBpm, bodySec, tailSec, 'another-clip'))
  const demo = await repository.createTrack({ name: 'Demo', kind: 'instrument' })
  await repository.createClip({ trackId: demo.id, startSec: 2, duration: 4, name: 'Demo clip', midi })

  const volume = 'volume'
  const target = { kind: 'track' as const, trackId: demo.id }

  const envelope: AutomationEnvelope = {
    id: 'demo-volume', projectId: project.id, target, targetKey: automationTargetKey(target, volume), parameterId: volume, enabled: true, updatedAt: 1,
    points: [2.5, 3.5, 4.5, 5.5].map((timeSec, index) => ({ id: 'p' + index, timeSec, value: [0.2, 0.4, 0.6, 0.8][index] ?? 0, interpolation: 'linear' as const })),
  }

  await setLocalAutomationEnvelope(project.id, envelope)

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
  await settle(() => clipEl(a.id) !== null && clipEl(audio.id) !== null && laneEl(demo.id) !== null)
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

  const selectRange = async (from: string, to: string, startSec: number, endSec: number) => {
    await drag({ x: xOf(startSec), y: laneY(from) }, { x: xOf(endSec), y: laneY(to) })

    return selected()
  }

  const clear = async () => drag({ x: xOf(1.2), y: laneY(keys.id) }, { x: xOf(1.2), y: laneY(keys.id) })
  const rows = async (trackId: string) => (await repository.loadSnapshot()).clips.filter((clip) => clip.trackId === trackId).sort((x, y) => x.startSec - y.startSec)
  const coverage = async (trackId: string) => merge((await rows(trackId)).map((clip) => ({ start: clip.startSec, end: clip.startSec + clip.duration })))
  const covered = async (trackId: string, span: Span) => (await coverage(trackId)).some((entry) => entry.start < span.end - 0.01 && entry.end > span.start + 0.01)

  // What the timeline draws, as opposed to what is stored.
  const drawn = (trackId: string) => merge([...(laneEl(trackId)?.querySelectorAll<HTMLElement>('[data-timeline-clip-id]') ?? [])].map((element) => {
    const box = element.getBoundingClientRect()

    return { start: secOf(box.left), end: secOf(box.right) }
  }))

  const spansOf = (list: Span[]) => list.map((span) => ({ start: round(span.start), end: round(span.end) }))
  const everyTrack = [keys.id, audioTrack.id, gap.id, frozenTrack.id, demo.id]
  const layout = async () => Object.fromEntries(await Promise.all(everyTrack.map(async (id) => [id, spansOf(await coverage(id))])))

  const scenario = async (name: string, run: () => Promise<boolean>) => {
    try {
      results[name] = await run()
    } catch (error) {
      results[name] = false
      data[name + '-error'] = String(error instanceof Error ? error.stack : error)
    }
  }

  // 1 and 2: a range inside one clip.
  const keysBefore = await coverage(keys.id)
  let cutRange: Span | null = null
  let middleCutLanded = false
  await clear()

  await scenario('cut-range-middle-of-clip-leaves-two-clips-and-a-gap', async () => {
    cutRange = await selectRange(keys.id, keys.id, 3.2, 4.8)

    if (!cutRange) return false
    key('x')
    const range = cutRange
    middleCutLanded = await settle(async () => (await rows(keys.id)).length === 3)
    await sleep(600)
    // The lane must redraw the cut too, not only the stored rows.
    // The lane is clipped at the right edge of the window, so only the first 8 s are compared.
    const head = (spans: Span[]) => spans.flatMap((span) => span.start < 8 ? [{ start: span.start, end: Math.min(span.end, 8) }] : [])
    const redrawn = await settle(async () => sameSpans(head(drawn(keys.id)), head(await coverage(keys.id))))
    const after = await rows(keys.id)
    data.middleCut = { range: spansOf([range]), after: after.map((clip) => ({ start: round(clip.startSec), end: round(clip.startSec + clip.duration) })) }

    return after.length === 3 && near(after[0]?.startSec ?? 0, 2) && near((after[0]?.startSec ?? 0) + (after[0]?.duration ?? 0), range.start)
      && near(after[1]?.startSec ?? 0, range.end) && near((after[1]?.startSec ?? 0) + (after[1]?.duration ?? 0), 6) && !(await covered(keys.id, range)) && redrawn
  })

  await scenario('cut-then-paste-restores-the-material-at-the-marker', async () => {
    key('v')
    const pasted = await settle(async () => (await rows(keys.id)).length === 4)
    await sleep(300)

    return middleCutLanded && pasted && sameSpans(await coverage(keys.id), keysBefore)
  })

  // 3: three tracks, one with a gap inside the range.
  await clear()
  const before = await layout()

  await scenario('cut-range-over-several-tracks-with-a-gap', async () => {
    const range = await selectRange(keys.id, gap.id, 3, 8.5)

    if (!range) return false
    key('x')
    await settle(async () => !(await covered(keys.id, range)) && !(await covered(gap.id, range)))
    await sleep(600)
    const cut = await layout()
    const emptied = !(await covered(keys.id, range)) && !(await covered(audioTrack.id, range)) && !(await covered(gap.id, range))
    // The span between the two Gap clips was empty, so the paste must not invent material there.
    key('v')
    await settle(async () => await covered(gap.id, { start: range.end - 1.3, end: range.end - 1.2 }))
    await sleep(400)
    const pasted = await layout()
    data.severalTracks = { range: spansOf([range]), before, cut, pasted }

    return emptied && everyTrack.slice(0, 3).every((id) => sameSpans(pasted[id] ?? [], before[id] ?? []))
      && !(await covered(gap.id, { start: 3.2, end: 6.8 }))
  })

  // 4: automation inside the range.
  const pointTimes = async () => (await loadLocalAutomationEnvelopes(project.id)).find((entry) => entry.targetKey === envelope.targetKey)?.points.map((point) => round(point.timeSec)) ?? []

  await scenario('cut-range-includes-automation', async () => {
    await clear()
    const range = await selectRange(demo.id, demo.id, 3, 5)

    if (!range) return false
    key('x')
    await settle(async () => !(await pointTimes()).some((time) => time > range.start + 0.05 && time < range.end - 0.05))
    const cut = await pointTimes()
    await sleep(600)
    key('v')
    await settle(async () => (await pointTimes()).some((time) => near(time, 3.5)))
    await sleep(300)
    const pasted = await pointTimes()
    data.automation = { range: spansOf([range]), seeded: [2.5, 3.5, 4.5, 5.5], cut, pasted }

    return !cut.some((time) => time > range.start + 0.05 && time < range.end - 0.05) && cut.some((time) => near(time, 2.5)) && cut.some((time) => near(time, 5.5))
      && pasted.some((time) => near(time, 3.5)) && pasted.some((time) => near(time, 4.5))
  })

  // 6 before 5: Cut with only a track selected must not reach track delete.
  await scenario('cut-with-only-a-track-selected-does-nothing', async () => {
    await clear()
    const clipsBefore = (await repository.loadSnapshot()).clips.length
    const tracksBefore = (await repository.loadSnapshot()).tracks.length
    key('x')
    await sleep(600)
    const snapshot = await repository.loadSnapshot()
    data.trackOnly = { clipsBefore, clipsAfter: snapshot.clips.length, tracksBefore, tracksAfter: snapshot.tracks.length, dialog: dialogText() }

    return snapshot.clips.length === clipsBefore && snapshot.tracks.length === tracksBefore && dialogText() === ''
  })

  // 5: selected clips, no range.
  await scenario('cut-selected-clips-with-no-range', async () => {
    await clear()
    const last = (await rows(keys.id)).at(-1)
    const element = last ? clipEl(last.id) : null
    const box = element?.getBoundingClientRect()

    if (!last || !box) return false
    await drag({ x: box.left + box.width / 2, y: box.top + 8 }, { x: box.left + box.width / 2, y: box.top + 8 })
    const count = (await rows(keys.id)).length
    const brief = async () => (await rows(keys.id)).map((clip) => ({ id: clip.id.slice(-4), start: round(clip.startSec), duration: round(clip.duration) }))
    const beforeCut = await brief()
    key('x')
    const removed = await settle(async () => (await rows(keys.id)).length === count - 1 && !(await rows(keys.id)).some((clip) => clip.id === last.id))
    const afterCut = await brief()
    key('v')
    const restored = await settle(async () => (await rows(keys.id)).length === count)
    const returned = (await rows(keys.id)).some((clip) => near(clip.duration, last.duration))
    data.selectedClip = { removed, restored, duration: round(last.duration), beforeCut, afterCut, after: await brief() }

    return removed && restored && returned
  })

  // 7: fades survive an undo of a single cut.
  await scenario('cut-is-one-undo-step', async () => {
    await clear()
    const describe = (list: Awaited<ReturnType<typeof rows>>) => list.map((clip) => ({ id: clip.id, start: round(clip.startSec), duration: round(clip.duration), fades: JSON.stringify(clip.fades) }))
    const original = describe(await rows(audioTrack.id))
    const range = await selectRange(audioTrack.id, audioTrack.id, 2.5, 3.3)

    if (!range) return false
    key('x')
    const cut = await settle(async () => !(await covered(audioTrack.id, range)))
    // One undo, whatever the cut had to restore: the clips it trimmed or split come back with their ids and fades.
    key('z')
    const restoredAll = await settle(async () => JSON.stringify(describe(await rows(audioTrack.id))) === JSON.stringify(original))
    data.undo = { original, restored: describe(await rows(audioTrack.id)) }

    return cut && restoredAll
  })

  // 8: a refused cut must leave the clipboard alone.
  await scenario('cut-on-a-frozen-track-is-refused-and-clipboard-keeps-previous-content', async () => {
    await clear()
    const copied = await selectRange(audioTrack.id, audioTrack.id, 2.4, 3)

    if (!copied) return false
    key('c')
    await sleep(200)
    const frozenBefore = await rows(frozenTrack.id)
    const frozenRange = await selectRange(frozenTrack.id, frozenTrack.id, 3, 4)

    if (!frozenRange) return false
    key('x')
    await sleep(800)
    const frozenAfter = await rows(frozenTrack.id)
    const audioCount = (await rows(audioTrack.id)).length
    key('v')
    const pasted = await settle(async () => (await rows(audioTrack.id)).length === audioCount + 1)
    const notice = dialogText()
    data.frozen = { frozenBefore: frozenBefore.length, frozenAfter: frozenAfter.length, notice, pasted }
    // The refusal dialog is modal; closing it leaves the keys to the timeline again.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    document.querySelector('[role="dialog"], [role="alertdialog"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await sleep(500)

    return JSON.stringify(frozenAfter.map((clip) => [clip.id, clip.startSec, clip.duration])) === JSON.stringify(frozenBefore.map((clip) => [clip.id, clip.startSec, clip.duration]))
      && notice.includes('frozen') && pasted
  })

  // Screenshots: the Demo track, selected, cut and pasted back.
  const showSection = async (name: string) => {
    if (name === 'range-selected') {
      await clear()
      await selectRange(demo.id, demo.id, 3, 5)
    } else {
      key(name === 'after-cut' ? 'x' : 'v')
      await sleep(600)
    }

    Object.defineProperty(window, '__browserFixtureShown', { value: name, configurable: true })
  }

  Object.defineProperty(window, '__showFixtureSection', { value: (name: string) => { void showSection(name) } })

  Object.defineProperty(window, '__browserFixtureData', { value: data, configurable: true })
  Object.defineProperty(window, '__browserFixtureResults', { value: results, configurable: true })
}

main().catch((error) => {
  Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) })
})
