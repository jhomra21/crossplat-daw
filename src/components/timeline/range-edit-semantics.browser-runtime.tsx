// Page side of the range-edit semantics E2E (driver: range-edit-semantics.browser.test.ts).
//
// The real Timeline over a seeded local project; pointer events at screen coordinates and key presses, outcomes read from the local timeline repository.
// Each scenario owns its tracks, so scenario order does not matter.
//
// How the contract could fail, and the scenario that catches each
// - Moving a range away and back re-joins it with its neighbours   -> range-move-away-and-back-stays-separate
// - A drag that ends where it began re-joins or writes nothing     -> range-drag-dropped-at-the-origin-stays-separate
// - Ctrl range copy touches the source or does not land new clips  -> ctrl-range-copy-lands-new-clips-and-keeps-the-source
// - Ctrl range copy stacks on the clip it lands on                 -> ctrl-range-copy-onto-a-clip-overwrites-it
// - Ctrl+D then moving the duplicate selection leaves a clip under -> duplicate-range-then-drag-selection-over-a-clip-leaves-nothing-under
// - Ctrl+D then dragging the duplicate clip leaves a clip under    -> duplicate-range-then-drag-clip-over-a-clip-leaves-nothing-under
// - Ctrl+D of whole clips lands on a clip                          -> duplicate-whole-clips-never-overlap
// - Whole-clip drag or Ctrl-drag copy slides off or stacks on a clip -> whole-clip-drag-and-ctrl-copy-leave-nothing-under
// - A dropped clip cuts itself or its siblings, or one Undo is not enough -> whole-clip-drop-trims-the-target-and-one-undo-restores,
//   whole-clip-drop-never-cuts-itself, multi-clip-drop-never-cuts-its-own-clips, cross-track-clip-drop-replaces-and-undoes
// - Paste of whole clips lands on a clip                           -> paste-whole-clips-never-overlap
// - A time selection starting in empty space leaves the clip under its empty part when it is duplicated, pasted,
//   Ctrl-dragged or moved                                           -> time-selection-{duplicate,paste,ctrl-copy,move}-replaces-its-whole-span
// - A selected track empty in the range keeps the clip at the destination -> multi-track-time-selection-replaces-the-span-on-an-empty-track
// - Any case leaves two clips overlapping, stored or drawn         -> no-two-clips-overlap-anywhere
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
import { copyModifiers, drag, key, near, onPlatform, pointer, round, sameSpans, settle, sleep, type Modifiers, type Span } from '~/components/timeline/time-selection-editing-rig'
import { bodySec, freezeWav, rate, tailSec } from '~/components/timeline/track-freeze-rig'

const results: Record<string, boolean> = {}
const data: Record<string, JsonValue> = {}
const steps: Record<string, JsonValue> = {}
const midi = { wave: 'sine' as const, notes: [{ id: 'n', beat: 0, length: 2, pitch: 60, velocity: 1 }] }
const clipEl = (id: string) => document.querySelector<HTMLElement>('[data-timeline-clip-id="' + id + '"]')
const laneEl = (trackId: string) => document.querySelector<HTMLElement>('[data-timeline-track-lane="' + trackId + '"]')
const rangeRects = () => [...document.querySelectorAll<HTMLElement>('div[class*="bg-blue-400/12"]')].map((element) => element.getBoundingClientRect())
const ghosts = () => document.querySelectorAll('[data-timeline-clip-id^="__dup_preview:"]').length
const press = (name: string) => window.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, composed: true }))

const main = async () => {
  const project = await createLocalProject('Range edit semantics ' + crypto.randomUUID())
  const repository = createLocalTimelineRepository(project.id)
  const asset = await createLocalAsset({ projectId: project.id, file: freezeWav(), metadata: { sourceKind: 'upload', durationSec: bodySec + tailSec, sampleRate: rate, channelCount: 2 } })
  const trackIds: string[] = []

  const addTrack = async (name: string, kind: 'instrument' | 'audio' = 'instrument') => {
    const track = await repository.createTrack({ name, kind })
    trackIds.push(track.id)

    return track
  }

  const addClip = (trackId: string, startSec: number, endSec: number, name: string, kind: 'instrument' | 'audio' = 'instrument') => repository.createClip(
    kind === 'audio'
      ? { trackId, startSec, duration: endSec - startSec, name, sourceAssetId: asset.id, sourceKind: 'upload', sourceDurationSec: bodySec + tailSec, sourceSampleRate: rate, sourceChannelCount: 2 }
      : { trackId, startSec, duration: endSec - startSec, name, midi },
  )

  // Time <-> pixels come from this clip, which is 4 s wide.
  const calib = await addTrack('Calibration')
  const calibClip = await addClip(calib.id, 2, 6, 'Calibration clip')
  const awayBack = await addTrack('Away and back')
  await addClip(awayBack.id, 2, 6, 'whole')
  const origin = await addTrack('Origin drop')
  await addClip(origin.id, 2, 6, 'whole')
  const copyFree = await addTrack('Copy free', 'audio')
  await addClip(copyFree.id, 2, 4, 'audio', 'audio')

  const keyTracks = [
    { name: 'mac-option', platform: 'mac', modifiers: { altKey: true }, copies: true, moves: true },
    { name: 'mac-ctrl', platform: 'mac', modifiers: { ctrlKey: true }, copies: false, moves: false },
    { name: 'windows-ctrl', platform: 'windows', modifiers: { ctrlKey: true }, copies: true, moves: true },
    { name: 'windows-option', platform: 'windows', modifiers: { altKey: true }, copies: false, moves: true },
  ] satisfies { name: string; platform: 'mac' | 'windows'; modifiers: Modifiers; copies: boolean; moves: boolean }[]

  const keyTrackIds = new Map<string, string>()

  for (const entry of keyTracks) {
    const track = await addTrack(entry.name)
    keyTrackIds.set(entry.name, track.id)
    await addClip(track.id, 2, 4, 'source')
  }

  const copyOnto = await addTrack('Copy onto')
  await addClip(copyOnto.id, 2, 4, 'source')
  await addClip(copyOnto.id, 6, 8, 'target')
  const dupSel = await addTrack('Duplicate selection', 'audio')
  await addClip(dupSel.id, 2, 4, 'source', 'audio')
  await addClip(dupSel.id, 6, 8, 'target', 'audio')
  const dupClip = await addTrack('Duplicate clip', 'audio')
  await addClip(dupClip.id, 2, 4, 'source', 'audio')
  await addClip(dupClip.id, 6, 8, 'target', 'audio')
  const dupWhole = await addTrack('Duplicate whole')
  await addClip(dupWhole.id, 2, 4, 'source')
  await addClip(dupWhole.id, 4.5, 6.5, 'next')
  const dragClip = await addTrack('Drag clip')
  await addClip(dragClip.id, 2, 4, 'mover')
  await addClip(dragClip.id, 6, 8, 'target')
  const ctrlClip = await addTrack('Ctrl clip')
  await addClip(ctrlClip.id, 2, 4, 'source')
  await addClip(ctrlClip.id, 6, 8, 'target')
  const undoClip = await addTrack('Undo clip')
  await addClip(undoClip.id, 2, 4, 'mover')
  await addClip(undoClip.id, 6, 8, 'target')
  const selfCut = await addTrack('Self cut')
  await addClip(selfCut.id, 2, 6, 'mover')
  await addClip(selfCut.id, 7, 9, 'neighbour')
  const multi = await addTrack('Multi drop')
  await addClip(multi.id, 2, 3, 'a')
  await addClip(multi.id, 4, 5, 'b')
  await addClip(multi.id, 6, 9, 'target')
  const crossFrom = await addTrack('Cross from')
  await addClip(crossFrom.id, 2, 4, 'mover')
  const crossTo = await addTrack('Cross to')
  await addClip(crossTo.id, 6, 8, 'target')
  const pasteTrack = await addTrack('Paste')
  await addClip(pasteTrack.id, 2, 4, 'source')
  await addClip(pasteTrack.id, 6, 8, 'target')

  // A selection over 2..6 whose left part is empty, then a clip at 8 that the copy at 6..10 or 8..12 lands on.
  const spanTrack = async (name: string, targetStartSec: number) => {
    const track = await addTrack(name)
    await addClip(track.id, 4, 6, 'source')
    await addClip(track.id, targetStartSec, 14, 'target')

    return track
  }

  const spanDuplicate = await spanTrack('Span duplicate', 6)
  const spanPaste = await spanTrack('Span paste', 8)
  const spanCtrl = await spanTrack('Span ctrl copy', 8)
  const spanMove = await spanTrack('Span move', 8)
  const spanFrom = await addTrack('Span from')
  await addClip(spanFrom.id, 4, 6, 'source')
  const spanEmpty = await addTrack('Span empty')
  await addClip(spanEmpty.id, 8, 12, 'target')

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
  await settle(() => clipEl(calibClip.id) !== null && laneEl(calib.id) !== null)
  await sleep(500)

  const box = clipEl(calibClip.id)?.getBoundingClientRect()
  const pps = (box?.width ?? 0) / 4
  const xOf = (sec: number) => (box?.left ?? 0) + (sec - 2) * pps
  const secOf = (x: number) => 2 + (x - (box?.left ?? 0)) / pps
  const laneY = (trackId: string) => (laneEl(trackId)?.getBoundingClientRect().top ?? 0) + 60

  const selected = (): Span | null => {
    const rect = rangeRects()[0]

    return rect ? { start: secOf(rect.left), end: secOf(rect.right) } : null
  }

  const reveal = async (...ids: string[]) => {
    for (const id of ids) laneEl(id)?.scrollIntoView({ block: 'nearest' })
    await sleep(80)
  }

  const rows = async (trackId: string) => (await repository.loadSnapshot()).clips.filter((clip) => clip.trackId === trackId).sort((x, y) => x.startSec - y.startSec)
  const pieces = async (trackId: string) => (await rows(trackId)).map((clip) => ({ start: clip.startSec, end: clip.startSec + clip.duration }))
  const fingerprint = async (trackId: string) => JSON.stringify((await rows(trackId)).map((clip) => [clip.id, round(clip.startSec), round(clip.duration)]))
  const spansOf = (list: Span[]) => list.map((span) => ({ start: round(span.start), end: round(span.end) }))

  // The clips drawn under a node, ghosts left out.
  const drawnIn = (root: ParentNode | null) => [...root?.querySelectorAll<HTMLElement>('[data-timeline-clip-id]') ?? []].flatMap((element) => {
    const id = element.dataset.timelineClipId ?? ''
    const rect = element.getBoundingClientRect()

    return id.startsWith('__dup_preview:') ? [] : [{ id, start: secOf(rect.left), end: secOf(rect.right) }]
  })

  // Every track's clips as stored and as drawn, filed under the step that produced them.
  const record = async (label: string) => {
    const stored = (await repository.loadSnapshot()).clips.filter((clip) => trackIds.includes(clip.trackId))
    const drawn = drawnIn(document).map((entry) => ({ ...entry, start: round(entry.start), end: round(entry.end) }))

    steps[label] = { stored: stored.map((clip) => ({ id: clip.id.slice(-6), trackId: clip.trackId.slice(-6), startSec: round(clip.startSec), duration: round(clip.duration) })), drawn }
  }

  const overlapsOf = async (trackId: string) => {
    const list = await pieces(trackId)

    return list.flatMap((span, index) => index > 0 && span.start < (list[index - 1]?.end ?? 0) - 0.001 ? [trackId.slice(-6)] : [])
  }

  const drawnOverlaps = () => trackIds.flatMap((id) => {
    const spans = drawnIn(laneEl(id)).sort((x, y) => x.start - y.start)

    return spans.flatMap((span, index) => index > 0 && span.start < (spans[index - 1]?.end ?? 0) - 0.02 ? [id.slice(-6)] : [])
  })

  const overlapFindings: string[] = []

  // Checks the stored and the drawn clips of every track after a step; the last scenario fails on any finding.
  const checkNoOverlap = async (label: string) => {
    for (const id of trackIds) overlapFindings.push(...(await overlapsOf(id)).map((track) => label + ':stored:' + track))
    overlapFindings.push(...drawnOverlaps().map((track) => label + ':drawn:' + track))
  }

  const scenario = async (name: string, run: () => Promise<boolean>) => {
    try {
      results[name] = await run()
    } catch (error) {
      results[name] = false
      data[name + '-error'] = String(error instanceof Error ? error.stack : error)
    }
  }

  const clear = async (trackId: string) => {
    await reveal(trackId)
    await drag({ x: xOf(1.2), y: laneY(trackId) }, { x: xOf(1.2), y: laneY(trackId) })
  }

  const selectRange = async (trackId: string, startSec: number, endSec: number) => {
    await clear(trackId)
    await drag({ x: xOf(startSec), y: laneY(trackId) }, { x: xOf(endSec), y: laneY(trackId) })

    return selected()
  }

  // Presses at grabSec and drops deltaSec later; the gesture is the pointer's, as a person makes it.
  const dragBy = async (trackId: string, grabSec: number, deltaSec: number, modifiers: Modifiers = {}) => {
    await reveal(trackId)
    await drag({ x: xOf(grabSec), y: laneY(trackId) }, { x: xOf(grabSec + deltaSec), y: laneY(trackId) }, modifiers)
    await settle(async () => ghosts() === 0)
    await sleep(500)
  }

  const clipTitleDragBy = async (trackId: string, clipId: string, deltaSec: number, modifiers: Modifiers = {}) => {
    await reveal(trackId)
    const rect = clipEl(clipId)?.getBoundingClientRect()

    if (!rect) return false
    const from = { x: rect.left + rect.width / 2, y: rect.top + 8 }
    await drag(from, { x: from.x + deltaSec * pps, y: from.y }, modifiers)
    await settle(async () => ghosts() === 0)
    await sleep(500)

    return true
  }

  const undoTo = async (trackId: string, seed: string) => {
    await settle(async () => ghosts() === 0)
    key('z')

    return settle(async () => (await fingerprint(trackId)) === seed)
  }

  await scenario('range-move-away-and-back-stays-separate', async () => {
    const seed = await fingerprint(awayBack.id)
    const range = await selectRange(awayBack.id, 3, 4)

    if (!range) return false
    await dragBy(awayBack.id, 3.5, 3.5)
    await record('away-and-back:away')
    const away = await pieces(awayBack.id)
    const back = selected()

    if (!back) return false
    await dragBy(awayBack.id, back.start + 0.5, -3.5)
    await record('away-and-back:back')
    const after = await rows(awayBack.id)
    await checkNoOverlap('away-and-back')
    data.awayBack = { away: spansOf(away), back: spansOf(await pieces(awayBack.id)) }
    const separate = after.length === 3 && sameSpans(await pieces(awayBack.id), [{ start: 2, end: range.start }, { start: range.start, end: range.end }, { start: range.end, end: 6 }])
    key('z')
    await sleep(800)
    key('z')
    const restored = await settle(async () => (await fingerprint(awayBack.id)) === seed)
    await record('away-and-back:undone')

    return separate && restored
  })

  await scenario('range-drag-dropped-at-the-origin-stays-separate', async () => {
    const seed = await fingerprint(origin.id)
    const range = await selectRange(origin.id, 3, 4)

    if (!range) return false
    const y = laneY(origin.id)
    const start = { x: xOf(3.5), y }
    pointer(document.elementFromPoint(start.x, start.y) ?? document.body, 'pointerdown', start.x, start.y)

    for (const sec of [4.5, 5.5, 5, 4]) {
      pointer(window, 'pointermove', xOf(sec), y)
      await sleep(40)
    }

    pointer(window, 'pointermove', start.x, y)
    await sleep(40)
    pointer(window, 'pointerup', start.x, y)
    await settle(async () => ghosts() === 0)
    await sleep(800)
    await record('origin:dropped')
    await checkNoOverlap('origin')
    const after = await rows(origin.id)
    data.origin = { after: spansOf(await pieces(origin.id)), ids: after.map((clip) => clip.id.slice(-6)) }
    const separate = after.length === 3 && sameSpans(await pieces(origin.id), [{ start: 2, end: range.start }, { start: range.start, end: range.end }, { start: range.end, end: 6 }])
    const restored = await undoTo(origin.id, seed)
    await record('origin:undone')

    return separate && restored
  })

  await scenario('ctrl-range-copy-lands-new-clips-and-keeps-the-source', async () => {
    const seed = await fingerprint(copyFree.id)
    const range = await selectRange(copyFree.id, 2.5, 3.5)

    if (!range) return false
    await dragBy(copyFree.id, 3, 4, copyModifiers)
    await record('copy-free:copied')
    await checkNoOverlap('copy-free')
    const after = await rows(copyFree.id)
    data.copyFree = { range: spansOf([range]), after: spansOf(await pieces(copyFree.id)) }
    const source = after.find((clip) => clip.startSec < 2.1)
    const landed = after.length === 2 && near(source?.startSec ?? -1, 2) && near(source?.duration ?? -1, 2) && sameSpans(await pieces(copyFree.id), [{ start: 2, end: 4 }, { start: range.start + 4, end: range.end + 4 }])

    return landed && JSON.parse(seed)[0][0] === source?.id
  })

  // Option copies on Mac and Ctrl elsewhere. Ctrl-press on Mac is the secondary click, so it neither copies nor moves.
  await scenario('range-copy-key-follows-the-platform', async () => {
    const passed: boolean[] = []

    for (const entry of keyTracks) {
      const trackId = keyTrackIds.get(entry.name)

      if (!trackId || !await selectRange(trackId, 2.5, 3.5)) return false
      await onPlatform(entry.platform, () => dragBy(trackId, 3, 3, entry.modifiers))
      const spans = await pieces(trackId)
      data['keyTrack-' + entry.name] = spansOf(spans)

      const expected = !entry.moves
        ? [{ start: 2, end: 4 }]
        : entry.copies
          ? [{ start: 2, end: 4 }, { start: 5.5, end: 6.5 }]
          : [{ start: 2, end: 2.5 }, { start: 3.5, end: 4 }, { start: 5.5, end: 6.5 }]

      passed.push(sameSpans(spans, expected))
    }

    return passed.every(Boolean)
  })

  await scenario('ctrl-range-copy-onto-a-clip-overwrites-it', async () => {
    const range = await selectRange(copyOnto.id, 2, 3)

    if (!range) return false
    await dragBy(copyOnto.id, 2.5, 4, copyModifiers)
    await record('copy-onto:copied')
    await checkNoOverlap('copy-onto')
    data.copyOnto = { after: spansOf(await pieces(copyOnto.id)) }

    return sameSpans(await pieces(copyOnto.id), [{ start: 2, end: 4 }, { start: range.start + 4, end: range.end + 4 }, { start: range.end + 4, end: 8 }])
  })

  await scenario('duplicate-range-then-drag-selection-over-a-clip-leaves-nothing-under', async () => {
    const range = await selectRange(dupSel.id, 2, 4)

    if (!range) return false
    key('d')
    await settle(async () => (await rows(dupSel.id)).length === 3)
    await sleep(500)
    await record('dup-selection:duplicated')
    const duplicated = selected()

    if (!duplicated) return false
    await dragBy(dupSel.id, duplicated.start + 1, 2)
    await record('dup-selection:moved-over-target')
    await checkNoOverlap('dup-selection-move')
    press('Delete')
    await settle(async () => (await rows(dupSel.id)).length <= 1)
    await sleep(500)
    await record('dup-selection:deleted')
    await checkNoOverlap('dup-selection-delete')
    data.dupSelection = { duplicated: spansOf([duplicated]), after: spansOf(await pieces(dupSel.id)) }

    return sameSpans(await pieces(dupSel.id), [{ start: 2, end: 4 }])
  })

  await scenario('duplicate-range-then-drag-clip-over-a-clip-leaves-nothing-under', async () => {
    const range = await selectRange(dupClip.id, 2, 4)

    if (!range) return false
    key('d')
    await settle(async () => (await rows(dupClip.id)).length === 3)
    await sleep(500)
    const duplicate = (await rows(dupClip.id)).find((clip) => near(clip.startSec, range.end, 0.1))

    if (!duplicate) return false
    const target = (await rows(dupClip.id)).find((clip) => near(clip.startSec, 6))
    await clear(dupClip.id)
    await clipTitleDragBy(dupClip.id, duplicate.id, 2)
    const droppedOnTarget = (await rows(dupClip.id)).some((clip) => clip.id === target?.id)
    await record('dup-clip:dragged-over-target')
    await checkNoOverlap('dup-clip-drag')
    data.dupClipDragged = { after: spansOf(await pieces(dupClip.id)), duplicateAt: round((await rows(dupClip.id)).find((clip) => clip.id === duplicate.id)?.startSec ?? -1) }
    const landedAt = (await rows(dupClip.id)).find((clip) => clip.id === duplicate.id)?.startSec ?? -1
    await reveal(dupClip.id)
    const rect = clipEl(duplicate.id)?.getBoundingClientRect()

    if (rect) await drag({ x: rect.left + rect.width / 2, y: rect.top + 8 }, { x: rect.left + rect.width / 2, y: rect.top + 8 })
    press('Delete')
    await settle(async () => !(await rows(dupClip.id)).some((clip) => clip.id === duplicate.id))
    await sleep(500)
    await record('dup-clip:deleted')
    await checkNoOverlap('dup-clip-delete')
    data.dupClip = { landedAt: round(landedAt), after: spansOf(await pieces(dupClip.id)) }

    // The dropped clip lands where the pointer left it and the target it landed on is gone, so deleting it leaves nothing under it.
    return sameSpans(await pieces(dupClip.id), [{ start: 2, end: 4 }]) && near(landedAt, 6) && !droppedOnTarget
  })

  await scenario('duplicate-whole-clips-never-overlap', async () => {
    const [source] = await rows(dupWhole.id)

    if (!source) return false
    await reveal(dupWhole.id)
    await clear(dupWhole.id)
    const rect = clipEl(source.id)?.getBoundingClientRect()

    if (!rect) return false
    await drag({ x: rect.left + rect.width / 2, y: rect.top + 8 }, { x: rect.left + rect.width / 2, y: rect.top + 8 })
    key('d')
    await settle(async () => (await rows(dupWhole.id)).length === 3)
    await sleep(500)
    await record('dup-whole:duplicated')
    await checkNoOverlap('dup-whole')
    data.dupWhole = { after: spansOf(await pieces(dupWhole.id)) }

    return (await rows(dupWhole.id)).length === 3
  })

  await scenario('whole-clip-drag-and-ctrl-copy-leave-nothing-under', async () => {
    const [mover] = await rows(dragClip.id)
    const [source, ctrlTarget] = await rows(ctrlClip.id)

    if (!mover || !source || !ctrlTarget) return false
    await clipTitleDragBy(dragClip.id, mover.id, 4)
    await record('drag-clip:moved-over-target')
    await checkNoOverlap('drag-clip')
    await clear(ctrlClip.id)
    await clipTitleDragBy(ctrlClip.id, source.id, 4, copyModifiers)
    await record('ctrl-clip:copied-over-target')
    await checkNoOverlap('ctrl-clip')
    data.wholeClip = { moved: spansOf(await pieces(dragClip.id)), copied: spansOf(await pieces(ctrlClip.id)) }
    const moved = (await rows(dragClip.id)).filter((clip) => clip.id === mover.id)
    const copied = await rows(ctrlClip.id)

    // Both land exactly where they were dropped and the target under each is gone.
    const landed = sameSpans(await pieces(dragClip.id), [{ start: 6, end: 8 }]) && moved.length === 1
      && sameSpans(await pieces(ctrlClip.id), [{ start: 2, end: 4 }, { start: 6, end: 8 }]) && copied[0]?.id === source.id && copied[1]?.id !== ctrlTarget.id

    // Deleting a dropped clip leaves nothing under it.
    await clear(dragClip.id)
    const movedRect = clipEl(mover.id)?.getBoundingClientRect()

    if (movedRect) await drag({ x: movedRect.left + movedRect.width / 2, y: movedRect.top + 8 }, { x: movedRect.left + movedRect.width / 2, y: movedRect.top + 8 })
    press('Delete')
    await settle(async () => (await rows(dragClip.id)).length === 0)
    await clear(ctrlClip.id)
    const copy = copied[1]
    const copyRect = copy ? clipEl(copy.id)?.getBoundingClientRect() : undefined

    if (copyRect) await drag({ x: copyRect.left + copyRect.width / 2, y: copyRect.top + 8 }, { x: copyRect.left + copyRect.width / 2, y: copyRect.top + 8 })
    press('Delete')
    await settle(async () => (await rows(ctrlClip.id)).length === 1)
    await sleep(500)
    await record('whole-clip:deleted')
    await checkNoOverlap('whole-clip-delete')

    return landed && (await rows(dragClip.id)).length === 0 && sameSpans(await pieces(ctrlClip.id), [{ start: 2, end: 4 }])
  })

  await scenario('whole-clip-drop-trims-the-target-and-one-undo-restores', async () => {
    const seed = await fingerprint(undoClip.id)
    const [mover] = await rows(undoClip.id)

    if (!mover) return false
    await clipTitleDragBy(undoClip.id, mover.id, 3)
    await record('undo-clip:dropped')
    await checkNoOverlap('undo-clip')
    const dropped = await pieces(undoClip.id)
    data.undoClip = { dropped: spansOf(dropped) }
    const trimmed = sameSpans(dropped, [{ start: 5, end: 7 }, { start: 7, end: 8 }])
    const restored = await undoTo(undoClip.id, seed)
    await record('undo-clip:undone')
    await checkNoOverlap('undo-clip-undone')

    return trimmed && restored
  })

  await scenario('whole-clip-drop-never-cuts-itself', async () => {
    const seed = await fingerprint(selfCut.id)
    const [mover] = await rows(selfCut.id)

    if (!mover) return false
    await clipTitleDragBy(selfCut.id, mover.id, 2)
    await record('self-cut:dropped')
    await checkNoOverlap('self-cut')
    const after = await rows(selfCut.id)
    data.selfCut = { after: spansOf(await pieces(selfCut.id)) }
    const whole = after.filter((clip) => clip.id === mover.id).length === 1 && sameSpans(await pieces(selfCut.id), [{ start: 4, end: 8 }, { start: 8, end: 9 }])

    return whole && await undoTo(selfCut.id, seed)
  })

  await scenario('multi-clip-drop-never-cuts-its-own-clips', async () => {
    const seed = await fingerprint(multi.id)
    const [a, b] = await rows(multi.id)

    if (!a || !b) return false
    await reveal(multi.id)
    await clear(multi.id)

    for (const [clip, shiftKey] of [[a, false], [b, true]] as const) {
      const rect = clipEl(clip.id)?.getBoundingClientRect()

      if (rect) await drag({ x: rect.left + rect.width / 2, y: rect.top + 8 }, { x: rect.left + rect.width / 2, y: rect.top + 8 }, { shiftKey })
    }

    await clipTitleDragBy(multi.id, b.id, 2, { shiftKey: false })
    await record('multi:dropped')
    await checkNoOverlap('multi')
    const after = await rows(multi.id)
    data.multi = { after: spansOf(await pieces(multi.id)) }
    const kept = after.filter((clip) => clip.id === a.id || clip.id === b.id).length === 2 && sameSpans(await pieces(multi.id), [{ start: 4, end: 5 }, { start: 6, end: 7 }, { start: 7, end: 9 }])

    return kept && await undoTo(multi.id, seed)
  })

  await scenario('cross-track-clip-drop-replaces-and-undoes', async () => {
    const seedFrom = await fingerprint(crossFrom.id)
    const [mover] = await rows(crossFrom.id)

    if (!mover) return false
    await reveal(crossFrom.id, crossTo.id)
    const rect = clipEl(mover.id)?.getBoundingClientRect()

    if (!rect) return false
    await drag({ x: rect.left + rect.width / 2, y: rect.top + 8 }, { x: rect.left + rect.width / 2 + 4 * pps, y: laneY(crossTo.id) })
    await settle(async () => ghosts() === 0)
    await sleep(500)
    await record('cross:dropped')
    await checkNoOverlap('cross')
    data.cross = { from: spansOf(await pieces(crossFrom.id)), to: spansOf(await pieces(crossTo.id)) }
    const landed = (await rows(crossFrom.id)).length === 0 && sameSpans(await pieces(crossTo.id), [{ start: 6, end: 8 }]) && (await rows(crossTo.id))[0]?.id === mover.id
    key('z')
    // A target that was deleted whole comes back as a new clip, so its place is compared, not its id.
    const restored = await settle(async () => (await fingerprint(crossFrom.id)) === seedFrom && sameSpans(await pieces(crossTo.id), [{ start: 6, end: 8 }]) && (await rows(crossTo.id)).length === 1)

    return landed && restored
  })

  await scenario('paste-whole-clips-never-overlap', async () => {
    const [source] = await rows(pasteTrack.id)

    if (!source) return false
    await clear(pasteTrack.id)
    const rect = clipEl(source.id)?.getBoundingClientRect()

    if (!rect) return false
    await drag({ x: rect.left + rect.width / 2, y: rect.top + 8 }, { x: rect.left + rect.width / 2, y: rect.top + 8 })
    key('c')
    await sleep(200)
    await selectRange(pasteTrack.id, 6.5, 7)
    key('v')
    await settle(async () => (await rows(pasteTrack.id)).length >= 3)
    await sleep(500)
    await record('paste:pasted')
    await checkNoOverlap('paste')
    data.paste = { after: spansOf(await pieces(pasteTrack.id)) }

    return (await rows(pasteTrack.id)).length >= 3
  })

  // Runs one edit over the selection 2..6 and returns the stored spans, then undoes it and reports whether the track came back exactly.
  const spanScenario = async (label: string, trackId: string, edit: () => Promise<void>, expected: Span[]) => {
    const seed = await fingerprint(trackId)

    if (!(await selectRange(trackId, 2, 6))) return false
    await edit()
    await sleep(500)
    await record(label + ':edited')
    await checkNoOverlap(label)
    const after = await pieces(trackId)
    data[label] = { after: spansOf(after) }
    const replaced = sameSpans(after, expected)
    const restored = await undoTo(trackId, seed)
    await record(label + ':undone')
    await checkNoOverlap(label + '-undone')

    return replaced && restored
  }

  await scenario('time-selection-duplicate-replaces-its-whole-span', () => spanScenario('span-duplicate', spanDuplicate.id, async () => {
    key('d')
    await settle(async () => (await rows(spanDuplicate.id)).length === 3)
  }, [{ start: 4, end: 6 }, { start: 8, end: 10 }, { start: 10, end: 14 }]))

  await scenario('time-selection-paste-replaces-its-whole-span', () => spanScenario('span-paste', spanPaste.id, async () => {
    key('c')
    await sleep(200)
    await selectRange(spanPaste.id, 8, 9)
    key('v')
    await settle(async () => (await rows(spanPaste.id)).length === 3)
  }, [{ start: 4, end: 6 }, { start: 10, end: 12 }, { start: 12, end: 14 }]))

  await scenario('time-selection-ctrl-copy-replaces-its-whole-span', () => spanScenario('span-ctrl-copy', spanCtrl.id, async () => {
    await dragBy(spanCtrl.id, 5, 6, copyModifiers)
  }, [{ start: 4, end: 6 }, { start: 10, end: 12 }, { start: 12, end: 14 }]))

  await scenario('time-selection-move-replaces-its-whole-span', () => spanScenario('span-move', spanMove.id, async () => {
    await dragBy(spanMove.id, 5, 6)
  }, [{ start: 10, end: 12 }, { start: 12, end: 14 }]))

  await scenario('multi-track-time-selection-replaces-the-span-on-an-empty-track', async () => {
    const seeds = [await fingerprint(spanFrom.id), await fingerprint(spanEmpty.id)]
    await reveal(spanFrom.id, spanEmpty.id)
    await clear(spanFrom.id)
    await drag({ x: xOf(2), y: laneY(spanFrom.id) }, { x: xOf(6), y: laneY(spanEmpty.id) })
    key('d')
    await settle(async () => (await rows(spanFrom.id)).length === 2)
    await sleep(500)
    await record('span-multi:duplicated')
    await checkNoOverlap('span-multi')
    const from = await pieces(spanFrom.id)
    const empty = await pieces(spanEmpty.id)
    data.spanMulti = { from: spansOf(from), empty: spansOf(empty) }
    const replaced = sameSpans(from, [{ start: 4, end: 6 }, { start: 8, end: 10 }]) && sameSpans(empty, [{ start: 10, end: 12 }])
    key('z')
    const restored = await settle(async () => (await fingerprint(spanFrom.id)) === seeds[0] && (await fingerprint(spanEmpty.id)) === seeds[1])

    return replaced && restored
  })

  await scenario('no-two-clips-overlap-anywhere', async () => {
    await checkNoOverlap('final')
    data.overlaps = overlapFindings

    return overlapFindings.length === 0
  })

  data.steps = steps
  Object.defineProperty(window, '__browserFixtureData', { value: data, configurable: true })
  Object.defineProperty(window, '__browserFixtureResults', { value: results, configurable: true })
}

main().catch((error) => {
  Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) })
})
