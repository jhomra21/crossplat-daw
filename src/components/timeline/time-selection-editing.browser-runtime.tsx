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
//
// Dragging a selection (the Move tracks below)
// - A drag inside the range does not move the material -> drag-inside-selection-moves-only-the-selected-part, drag-from-empty-space-inside-the-selection-also-moves-it
// - The selection is left behind or lands off the grid -> selection-follows-the-moved-material, move-snaps-to-the-grid
// - Tracks, gaps, automation or content offsets are lost -> move-over-several-tracks-keeps-gaps, move-carries-automation, move-of-midi-and-audio-keeps-content-offsets, move-keeps-outer-fades-and-zeroes-cut-edges
// - The destination keeps what it should replace       -> drop-onto-an-overlapping-clip-replaces-the-covered-part, drag-onto-itself-by-one-grid-step
// - A no-op drop leaves an undo step, or a whole clip is re-created -> drop-at-the-start-position-changes-nothing-and-adds-no-undo-step, whole-clip-inside-selection-keeps-its-id
// - The drag takes over gestures it must leave alone   -> click-inside-selection-without-drag-still-selects-the-clip-and-clears-the-range, shift-press-inside-selection-still-extends, title-bar-drag-inside-selection-still-moves-the-whole-clip, touch-drag-inside-selection-does-nothing
// - A cancelled drag changes the project               -> escape-during-drag-cancels
// - Undo or redo is more than one step, or stale       -> undo-restores-and-redo-reapplies-in-one-step-each, edit-made-behind-the-drag-is-respected
// - A refused move loses the selection                 -> move-on-a-frozen-track-is-refused-with-a-notice-and-the-selection-stays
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
import { gridStepSec } from '~/lib/timeline-utils'
import { DEFAULT_BPM, DEFAULT_GRID } from '@daw-browser/timeline-core/project-defaults'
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

type Modifiers = { shiftKey?: boolean; pointerType?: 'mouse' | 'touch' }

const pointer = (target: EventTarget, type: string, x: number, y: number, modifiers: Modifiers = {}) => target.dispatchEvent(new PointerEvent(type, {
  bubbles: true, cancelable: true, composed: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, isPrimary: true, pointerId: 1,
  pointerType: modifiers.pointerType ?? 'mouse', clientX: x, clientY: y, shiftKey: modifiers.shiftKey ?? false,
}))

// `midway` runs once, after half of the moves, so a scenario can change the project while the pointer is still down.
const drag = async (from: Point, to: Point, options: Modifiers & { midway?: () => Promise<void> } = {}) => {
  pointer(document.elementFromPoint(from.x, from.y) ?? document.body, 'pointerdown', from.x, from.y, options)

  for (let step = 1; step <= 6; step++) {
    pointer(window, 'pointermove', from.x + (to.x - from.x) * step / 6, from.y + (to.y - from.y) * step / 6, options)
    await sleep(30)

    if (step === 3) await options.midway?.()
  }

  pointer(window, 'pointerup', to.x, to.y, options)
  await sleep(150)
}

const key = (letter: string, shiftKey = false) => window.dispatchEvent(new KeyboardEvent('keydown', {
  key: letter, code: 'Key' + letter.toUpperCase(), metaKey: true, ctrlKey: true, shiftKey, bubbles: true, cancelable: true, composed: true,
}))

const clipEl = (id: string) => document.querySelector<HTMLElement>('[data-timeline-clip-id="' + id + '"]')
const laneEl = (trackId: string) => document.querySelector<HTMLElement>('[data-timeline-track-lane="' + trackId + '"]')
const rangeRects = () => [...document.querySelectorAll<HTMLElement>('div[class*="bg-blue-400/12"]')].map((element) => element.getBoundingClientRect())
const dialogText = () => document.querySelector('[role="dialog"], [role="alertdialog"]')?.textContent ?? ''
const near = (a: number, b: number, within = tolerance) => Math.abs(a - b) <= within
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

  // The Move tracks: each scenario that drags a selection restores what it changed with one undo, so the next starts from this seed.
  const move = await repository.createTrack({ name: 'Move MIDI', kind: 'instrument' })
  const moveClip = await repository.createClip({ trackId: move.id, startSec: 2, duration: 4, name: 'Move clip', midi })
  const moveAudio = await repository.createTrack({ name: 'Move audio', kind: 'audio' })

  const moveAudioClip = await repository.createClip({
    trackId: moveAudio.id, startSec: 2, duration: 2, name: 'Move audio clip', sourceAssetId: asset.id, sourceKind: 'upload',
    sourceDurationSec: bodySec + tailSec, sourceSampleRate: rate, sourceChannelCount: 2, fades,
  })

  const moveGap = await repository.createTrack({ name: 'Move gap', kind: 'instrument' })
  await repository.createClip({ trackId: moveGap.id, startSec: 1, duration: 1, name: 'Move gap 1', midi })
  await repository.createClip({ trackId: moveGap.id, startSec: 3.5, duration: 1, name: 'Move gap 2', midi })
  const moveAuto = await repository.createTrack({ name: 'Move automation', kind: 'instrument' })
  await repository.createClip({ trackId: moveAuto.id, startSec: 2, duration: 4, name: 'Move auto clip', midi })
  const moveAutoTarget = { kind: 'track' as const, trackId: moveAuto.id }

  const moveEnvelope: AutomationEnvelope = {
    id: 'move-volume', projectId: project.id, target: moveAutoTarget, targetKey: automationTargetKey(moveAutoTarget, volume), parameterId: volume, enabled: true, updatedAt: 1,
    points: [2.5, 3.5, 4.5, 5.5].map((timeSec, index) => ({ id: 'm' + index, timeSec, value: [0.2, 0.4, 0.6, 0.8][index] ?? 0, interpolation: 'linear' as const })),
  }

  await setLocalAutomationEnvelope(project.id, moveEnvelope)
  const moveFrozen = await repository.createTrack({ name: 'Move frozen', kind: 'instrument' })
  await repository.createClip({ trackId: moveFrozen.id, startSec: 2, duration: 4, name: 'Move frozen clip', midi })
  const moveFreezeAsset = await createLocalAsset({ projectId: project.id, file: freezeWav(), metadata: { sourceKind: 'freeze', durationSec: bodySec + tailSec, sampleRate: rate, channelCount: 2 } })
  await setLocalTrackFreeze(project.id, freezeOf(moveFrozen.id, moveFreezeAsset.id, renderedBpm, bodySec, tailSec, 'another-clip'))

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

  // Dragging a selection. Every scenario starts from a cleared selection and ends with an undo that is checked against the seed.
  const gridStep = gridStepSec(DEFAULT_BPM, DEFAULT_GRID.denominator)

  const reveal = async (...trackIds: string[]) => {
    for (const id of trackIds) laneEl(id)?.scrollIntoView({ block: 'nearest' })
    await sleep(80)
  }

  const clean = async () => {
    await reveal(keys.id)
    await clear()
  }

  const fingerprint = async (trackId: string) => JSON.stringify((await rows(trackId)).map((clip) => [clip.id, round(clip.startSec), round(clip.duration)]))
  const pieces = async (trackId: string) => (await rows(trackId)).map((clip) => ({ start: clip.startSec, end: clip.startSec + clip.duration }))
  const noOverlap = async (trackId: string) => (await pieces(trackId)).every((span, index, list) => index === 0 || span.start >= (list[index - 1]?.end ?? 0) - 0.001)
  const ghosts = () => document.querySelectorAll('[data-timeline-clip-id^="__dup_preview:"]').length
  const seeds = { move: await fingerprint(move.id), audio: await fingerprint(moveAudio.id), gap: await fingerprint(moveGap.id), frozen: await fingerprint(moveFrozen.id) }

  // The ghosts go once a move has committed, pushed its undo step and selected the destination, so a key press before then would undo the step before it.
  const undo = async () => {
    await settle(async () => ghosts() === 0)
    key('z')
  }

  const undoTo = async (trackId: string, seed: string) => {
    await undo()

    return settle(async () => (await fingerprint(trackId)) === seed)
  }

  // Selects 'startSec'..'endSec' on the tracks 'from'..'to', then presses at 'grabSec' on the 'grabTrack' lane and drags by 'deltaSec'.
  const dragRange = async (input: { from: string; to?: string; startSec: number; endSec: number; grabTrack?: string; grabSec: number; deltaSec: number; modifiers?: Modifiers; midway?: () => Promise<void> }) => {
    await clean()
    await reveal(input.from, input.to ?? input.from)
    const range = await selectRange(input.from, input.to ?? input.from, input.startSec, input.endSec)

    if (!range) return null
    const y = laneY(input.grabTrack ?? input.from)
    await drag({ x: xOf(input.grabSec), y }, { x: xOf(input.grabSec + input.deltaSec), y }, { ...input.modifiers, midway: input.midway })

    return range
  }

  const sortedSpans = (list: Span[]) => list.slice().sort((a, b) => a.start - b.start)
  let firstMove: { range: Span; landed: boolean } | null = null

  await scenario('drag-inside-selection-moves-only-the-selected-part', async () => {
    const range = await dragRange({ from: move.id, startSec: 3, endSec: 4, grabSec: 3.5, deltaSec: 3.5 })

    if (!range) return false
    const landed = await settle(async () => (await rows(move.id)).length === 3)
    await sleep(500)
    firstMove = { range, landed }
    data.middleMove = { range: spansOf([range]), after: spansOf(await pieces(move.id)) }

    return landed && sameSpans(await pieces(move.id), [{ start: 2, end: range.start }, { start: range.end, end: 6 }, { start: range.start + 3.5, end: range.end + 3.5 }])
  })

  await scenario('selection-follows-the-moved-material', async () => {
    const now = selected()
    const was = firstMove?.range
    data.followed = { was: spansOf(was ? [was] : []), now: spansOf(now ? [now] : []) }

    return !!now && !!was && near(now.start, was.start + 3.5) && near(now.end, was.end + 3.5)
  })

  await undoTo(move.id, seeds.move)

  await scenario('move-snaps-to-the-grid', async () => {
    // 1.3 s past a start of 3 is 4.3 s, which is not a grid line: a snapped drop lands on the nearest one.
    const range = await dragRange({ from: move.id, startSec: 3, endSec: 4, grabSec: 3.5, deltaSec: 1.3 })

    if (!range) return false
    await settle(async () => (await rows(move.id)).length === 4)
    const after = await rows(move.id)
    const landed = after.find((clip) => near(clip.duration, 1) && clip.startSec > range.start + 1)
    data.snapped = { gridStep, after: spansOf(await pieces(move.id)) }

    const snapped = Math.round((range.start + 1.3) / gridStep) * gridStep

    return !!landed && Math.abs(landed.startSec - snapped) < 1e-6 && Math.abs(landed.startSec - (range.start + 1.3)) > 0.1
  })

  await undoTo(move.id, seeds.move)

  await scenario('drag-from-empty-space-inside-the-selection-also-moves-it', async () => {
    // The Move gap track holds 1-2 s and 3.5-4.5 s; 2.7 s is empty.
    const range = await dragRange({ from: moveGap.id, startSec: 1.5, endSec: 4, grabSec: 2.7, deltaSec: 3 })

    if (!range) return false
    const landed = await settle(async () => (await rows(moveGap.id)).length === 4)
    await sleep(300)
    data.emptyGrab = { range: spansOf([range]), after: spansOf(await pieces(moveGap.id)) }

    return landed && sameSpans(await pieces(moveGap.id), sortedSpans([
      { start: 1, end: range.start }, { start: range.end, end: 4.5 }, { start: range.start + 3, end: 5 }, { start: 6.5, end: range.end + 3 },
    ]))
  })

  await undoTo(moveGap.id, seeds.gap)

  await scenario('move-over-several-tracks-keeps-gaps', async () => {
    const range = await dragRange({ from: moveAudio.id, to: moveGap.id, startSec: 1.5, endSec: 4, grabSec: 2.7, grabTrack: moveGap.id, deltaSec: 3 })

    if (!range) return false
    const landed = await settle(async () => (await rows(moveGap.id)).length === 4 && (await rows(moveAudio.id)).some((clip) => near(clip.startSec, 5)))
    await sleep(300)
    const gap = await pieces(moveGap.id)
    const audioRows = await rows(moveAudio.id)
    data.severalMove = { range: spansOf([range]), audio: spansOf(await pieces(moveAudio.id)), gap: spansOf(gap) }

    // The audio clip lay wholly inside the range, so it is the same row, three seconds later.
    return landed && audioRows.length === 1 && audioRows[0]?.id === moveAudioClip.id && near(audioRows[0]?.startSec ?? 0, 5)
      && gap.length === 4 && near((gap[3]?.start ?? 0) - (gap[2]?.start ?? 0), 2)
  })

  await undoTo(moveGap.id, seeds.gap)
  await undoTo(moveAudio.id, seeds.audio)

  const autoTimes = async () => (await loadLocalAutomationEnvelopes(project.id)).find((entry) => entry.targetKey === moveEnvelope.targetKey)?.points.map((point) => round(point.timeSec)) ?? []

  await scenario('move-carries-automation', async () => {
    const range = await dragRange({ from: moveAuto.id, startSec: 3.1, endSec: 3.9, grabSec: 3.5, deltaSec: 3 })

    if (!range) return false
    await settle(async () => (await autoTimes()).some((time) => near(time, 6.5)))
    const times = await autoTimes()
    data.automationMove = { range: spansOf([range]), seeded: [2.5, 3.5, 4.5, 5.5], after: times }
    await undo()
    const back = await settle(async () => (await autoTimes()).some((time) => near(time, 3.5)))

    return back && !times.some((time) => near(time, 3.5, 0.02)) && times.some((time) => near(time, 6.5)) && [2.5, 4.5, 5.5].every((seed) => times.some((time) => near(time, seed)))
  })

  await scenario('move-of-midi-and-audio-keeps-content-offsets', async () => {
    const range = await dragRange({ from: move.id, to: moveAudio.id, startSec: 2.5, endSec: 3.5, grabSec: 3, grabTrack: moveAudio.id, deltaSec: 3.5 })

    if (!range) return false
    await settle(async () => (await rows(move.id)).length === 3 && (await rows(moveAudio.id)).length === 3)
    const midiPiece = (await rows(move.id)).find((clip) => near(clip.startSec, range.start + 3.5))
    const audioPiece = (await rows(moveAudio.id)).find((clip) => near(clip.startSec, range.start + 3.5))
    data.contentOffsets = { range: spansOf([range]), midi: midiPiece?.midiOffsetBeats ?? null, audio: audioPiece?.bufferOffsetSec ?? null, bpm: DEFAULT_BPM }

    // A piece taken from 0.5 s into the clip plays from there: 0.5 s of audio, and half a second of beats for the MIDI clip.
    return !!midiPiece && !!audioPiece && near((midiPiece.midiOffsetBeats ?? 0) * 60 / DEFAULT_BPM, range.start - 2) && near(audioPiece.bufferOffsetSec ?? 0, range.start - 2)
  })

  await undoTo(move.id, seeds.move)
  await undoTo(moveAudio.id, seeds.audio)

  await scenario('move-keeps-outer-fades-and-zeroes-cut-edges', async () => {
    const range = await dragRange({ from: moveAudio.id, startSec: 2, endSec: 3, grabSec: 2.5, deltaSec: 4 })

    if (!range) return false
    await settle(async () => (await rows(moveAudio.id)).length === 2)
    const [remainder, lifted] = await rows(moveAudio.id)
    data.fades = { lifted: lifted?.fades ?? null, remainder: remainder?.fades ?? null }

    // The lifted piece keeps the clip's fade-in at its outer left edge and has no fade where it was cut; the remainder keeps the fade-out.
    return near(lifted?.fades?.fadeInSec ?? -1, fades.fadeInSec) && near(lifted?.fades?.fadeOutSec ?? -1, 0)
      && near(remainder?.fades?.fadeInSec ?? -1, 0) && near(remainder?.fades?.fadeOutSec ?? -1, fades.fadeOutSec)
  })

  await undoTo(moveAudio.id, seeds.audio)

  await scenario('drop-onto-an-overlapping-clip-replaces-the-covered-part', async () => {
    const range = await dragRange({ from: move.id, startSec: 2.5, endSec: 3.5, grabSec: 3, deltaSec: 2 })

    if (!range) return false
    await settle(async () => (await rows(move.id)).length === 4)
    data.replace = { range: spansOf([range]), after: spansOf(await pieces(move.id)) }

    return await noOverlap(move.id) && sameSpans(await pieces(move.id), [{ start: 2, end: 2.5 }, { start: 3.5, end: 4.5 }, { start: 4.5, end: 5.5 }, { start: 5.5, end: 6 }])
  })

  await undoTo(move.id, seeds.move)

  await scenario('drag-onto-itself-by-one-grid-step', async () => {
    const range = await dragRange({ from: move.id, startSec: 3, endSec: 4, grabSec: 3.5, deltaSec: gridStep })

    if (!range) return false
    await settle(async () => (await rows(move.id)).length === 3)
    data.onto = { range: spansOf([range]), after: spansOf(await pieces(move.id)) }

    return await noOverlap(move.id) && sameSpans(await pieces(move.id), [{ start: 2, end: 3 }, { start: 3 + gridStep, end: 4 + gridStep }, { start: 4 + gridStep, end: 6 }])
  })

  await undoTo(move.id, seeds.move)

  await scenario('drop-at-the-start-position-changes-nothing-and-adds-no-undo-step', async () => {
    const range = await dragRange({ from: move.id, startSec: 3, endSec: 4, grabSec: 3.5, deltaSec: 3.5 })

    if (!range) return false
    const landed = await settle(async () => (await rows(move.id)).length === 3)
    const moved = await fingerprint(move.id)
    // Out and back: the drop lands on the start, so nothing is written.
    const y = laneY(move.id)
    const start = { x: xOf(range.start + 3.5 + 0.5), y }
    pointer(document.elementFromPoint(start.x, start.y) ?? document.body, 'pointerdown', start.x, start.y)

    for (const sec of [8, 9, 7.5, 7]) {
      pointer(window, 'pointermove', xOf(sec), y)
      await sleep(40)
    }

    pointer(window, 'pointermove', start.x, y)
    await sleep(40)
    pointer(window, 'pointerup', start.x, y)
    await sleep(800)
    const unchanged = (await fingerprint(move.id)) === moved
    // One undo must take back the first move; a step for the no-op drop would leave the move in place.
    const undone = await undoTo(move.id, seeds.move)
    data.noop = { landed, unchanged, undone }

    return landed && unchanged && undone
  })

  await scenario('whole-clip-inside-selection-keeps-its-id', async () => {
    await clean()
    await reveal(move.id)
    const range = await selectRange(move.id, move.id, 2, 6)

    if (!range) return false
    const y = laneY(move.id)
    await drag({ x: xOf(4), y }, { x: xOf(5.5), y })
    await settle(async () => near((await rows(move.id))[0]?.startSec ?? 0, range.start + 1.5))
    const after = await rows(move.id)
    data.wholeClip = { range: spansOf([range]), after: spansOf(await pieces(move.id)), sameId: after[0]?.id === moveClip.id }

    return after.length === 1 && after[0]?.id === moveClip.id && near(after[0]?.startSec ?? 0, range.start + 1.5)
  })

  await undoTo(move.id, seeds.move)

  await scenario('click-inside-selection-without-drag-still-selects-the-clip-and-clears-the-range', async () => {
    await clean()
    await reveal(move.id)
    const range = await selectRange(move.id, move.id, 3, 4)

    if (!range) return false
    const y = laneY(move.id)
    await drag({ x: xOf(3.5), y }, { x: xOf(3.5), y })
    await sleep(200)
    data.click = { range: spansOf([range]), stillSelected: selected() !== null, clipSelected: clipEl(moveClip.id)?.getAttribute('aria-pressed') ?? null }

    return selected() === null && clipEl(moveClip.id)?.getAttribute('aria-pressed') === 'true' && (await fingerprint(move.id)) === seeds.move
  })

  await scenario('shift-press-inside-selection-still-extends', async () => {
    await clean()
    await reveal(move.id)
    const range = await selectRange(move.id, move.id, 3, 5)

    if (!range) return false
    const y = laneY(move.id)
    // 4.6 s is inside the range and nearer its end, which is pulled in to the grid line at 4.5 s.
    const at = { x: xOf(4.6), y }
    pointer(document.elementFromPoint(at.x, at.y) ?? document.body, 'pointerdown', at.x, at.y, { shiftKey: true })
    pointer(window, 'pointerup', at.x, at.y, { shiftKey: true })
    await sleep(300)
    const now = selected()
    data.shiftExtend = { range: spansOf([range]), now: spansOf(now ? [now] : []) }

    return !!now && near(now.start, range.start) && near(now.end, 4.5) && (await fingerprint(move.id)) === seeds.move
  })

  await scenario('title-bar-drag-inside-selection-still-moves-the-whole-clip', async () => {
    await clean()
    await reveal(move.id)
    const range = await selectRange(move.id, move.id, 3, 4)
    const box = clipEl(moveClip.id)?.getBoundingClientRect()

    if (!range || !box) return false
    await drag({ x: xOf(3.5), y: box.top + 8 }, { x: xOf(5), y: box.top + 8 })
    await settle(async () => near((await rows(move.id))[0]?.startSec ?? 0, 3.5))
    const after = await rows(move.id)
    data.titleBar = { range: spansOf([range]), after: spansOf(await pieces(move.id)) }

    return after.length === 1 && after[0]?.id === moveClip.id && near(after[0]?.startSec ?? 0, 3.5)
  })

  await undoTo(move.id, seeds.move)

  await scenario('touch-drag-inside-selection-does-nothing', async () => {
    await clean()
    await reveal(move.id)
    const range = await selectRange(move.id, move.id, 3, 4)

    if (!range) return false
    const y = laneY(move.id)
    await drag({ x: xOf(3.5), y }, { x: xOf(7), y }, { pointerType: 'touch' })
    await sleep(600)
    data.touch = { range: spansOf([range]), after: spansOf(await pieces(move.id)), ghosts: ghosts() }

    return (await fingerprint(move.id)) === seeds.move && ghosts() === 0
  })

  await scenario('escape-during-drag-cancels', async () => {
    await clean()
    await reveal(move.id)
    const range = await selectRange(move.id, move.id, 3, 4)

    if (!range) return false
    const y = laneY(move.id)
    pointer(document.elementFromPoint(xOf(3.5), y) ?? document.body, 'pointerdown', xOf(3.5), y)

    for (let step = 1; step <= 6; step++) {
      pointer(window, 'pointermove', xOf(3.5 + step * 0.6), y)
      await sleep(30)
    }

    const duringGhosts = ghosts()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await sleep(100)
    const afterGhosts = ghosts()
    pointer(window, 'pointerup', xOf(7), y)
    await sleep(800)
    const now = selected()
    data.escape = { duringGhosts, afterGhosts, range: spansOf([range]), now: spansOf(now ? [now] : []) }

    return duringGhosts > 0 && afterGhosts === 0 && (await fingerprint(move.id)) === seeds.move && !!now && near(now.start, range.start) && near(now.end, range.end)
  })

  await scenario('undo-restores-and-redo-reapplies-in-one-step-each', async () => {
    const range = await dragRange({ from: move.id, startSec: 3, endSec: 4, grabSec: 3.5, deltaSec: 3.5 })

    if (!range) return false
    const landed = await settle(async () => (await rows(move.id)).length === 3)
    const moved = await pieces(move.id)
    const undone = await undoTo(move.id, seeds.move)
    key('z', true)
    const redone = await settle(async () => sameSpans(await pieces(move.id), moved))
    const again = await undoTo(move.id, seeds.move)
    data.history = { landed, undone, redone, again, moved: spansOf(moved) }

    return landed && undone && redone && again
  })

  await scenario('edit-made-behind-the-drag-is-respected', async () => {
    // 2.25-3.25 s is empty on this track; a clip written there while the pointer is down must travel with the selection.
    const range = await dragRange({
      from: moveGap.id, startSec: 2.25, endSec: 3.25, grabSec: 2.7, deltaSec: 3,
      midway: async () => { await repository.createClip({ trackId: moveGap.id, startSec: 2.5, duration: 0.5, name: 'Behind', midi }) },
    })

    if (!range) return false
    await settle(async () => !(await rows(moveGap.id)).some((clip) => near(clip.startSec, 2.5)))
    await sleep(300)
    const after = await rows(moveGap.id)
    data.behind = { range: spansOf([range]), after: spansOf(await pieces(moveGap.id)) }

    return after.some((clip) => near(clip.startSec, 5.5) && near(clip.duration, 0.5)) && !after.some((clip) => near(clip.startSec, 2.5)) && await noOverlap(moveGap.id)
  })

  await scenario('move-on-a-frozen-track-is-refused-with-a-notice-and-the-selection-stays', async () => {
    const range = await dragRange({ from: moveFrozen.id, startSec: 3, endSec: 4, grabSec: 3.5, deltaSec: 3.5 })

    if (!range) return false
    await settle(async () => dialogText() !== '')
    const notice = dialogText()
    const now = selected()
    data.frozenMove = { range: spansOf([range]), notice, now: spansOf(now ? [now] : []), ghosts: ghosts() }
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    document.querySelector('[role="dialog"], [role="alertdialog"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await sleep(500)

    return notice.includes('frozen') && (await fingerprint(moveFrozen.id)) === seeds.frozen && !!now && near(now.start, range.start) && near(now.end, range.end) && ghosts() === 0
  })

  // Screenshots: the Demo track, selected, cut and pasted back; then the Move MIDI track before, during and after a drag.
  const showSection = async (name: string) => {
    if (name === 'range-selected') {
      await clear()
      await selectRange(demo.id, demo.id, 3, 5)
    } else if (name === 'move-before') {
      await clean()
      await reveal(move.id)
      await selectRange(move.id, move.id, 3, 4)
    } else if (name === 'move-during') {
      const y = laneY(move.id)
      pointer(document.elementFromPoint(xOf(3.5), y) ?? document.body, 'pointerdown', xOf(3.5), y)

      for (let step = 1; step <= 6; step++) {
        pointer(window, 'pointermove', xOf(3.5 + step * 0.5), y)
        await sleep(30)
      }

      await sleep(200)
    } else if (name === 'move-after') {
      pointer(window, 'pointerup', xOf(6.5), laneY(move.id))
      await settle(async () => (await rows(move.id)).length === 3)
      await sleep(600)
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
