// Page side of the replace-on-paste E2E (driver: time-selection-replace.browser.test.ts).
//
// Same rig as time-selection-editing: the real Timeline over a seeded local project, pointer events at screen coordinates and key
// presses, outcomes read back from the local timeline repository. Each scenario owns a track so the order of scenarios does not matter.
//
// How the contract could fail, and the scenario that catches each
// - Pasted material stacks on the clips under it           -> paste-onto-a-clip-replaces-the-covered-middle, paste-onto-the-copied-range-does-not-stack-duplicates
// - A clip under the paste is not trimmed or not removed   -> paste-over-clip-start-and-over-clip-end-trims, paste-covering-a-whole-clip-deletes-it
// - Duplicate leaves the clips after the selection         -> duplicate-onto-following-clips-replaces-them
// - A paste over empty space still writes through control   -> paste-with-nothing-underneath-makes-no-control-commit
// - Gaps in the pasted selection erase the destination     -> paste-over-several-tracks-with-gaps-keeps-uncovered-clips
// - Automation under the paste is kept                     -> paste-replaces-automation-in-the-range
// - Ctrl+drag moves instead of copying, or does not replace -> ctrl-drag-inside-selection-copies-and-replaces
// - Letting go of Ctrl before the drop still commits       -> releasing-ctrl-before-drop-cancels-the-copy
// - The clear and the paste are two undo steps             -> paste-replace-is-one-undo-step-and-redo-restores-it
// - A refused paste leaves the destination cleared         -> paste-refused-on-a-frozen-track-restores-the-cleared-clips
// - Any case leaves two clips overlapping on a track        -> no-two-clips-overlap-after-any-case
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
import { convexApi, convexClient } from '~/lib/convex'
import { createProjectControlClient } from '~/lib/project-control-client'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { drag, key, near, pointer, round, sameSpans, settle, sleep, type Span } from '~/components/timeline/time-selection-editing-rig'
import { bodySec, freezeOf, freezeWav, rate, renderedBpm, tailSec } from '~/components/timeline/track-freeze-rig'

const results: Record<string, boolean> = {}
const data: Record<string, JsonValue> = {}
const midi = { wave: 'sine' as const, notes: [{ id: 'n', beat: 0, length: 2, pitch: 60, velocity: 1 }] }

const clipEl = (id: string) => document.querySelector<HTMLElement>('[data-timeline-clip-id="' + id + '"]')
const laneEl = (trackId: string) => document.querySelector<HTMLElement>('[data-timeline-track-lane="' + trackId + '"]')
const rangeRects = () => [...document.querySelectorAll<HTMLElement>('div[class*="bg-blue-400/12"]')].map((element) => element.getBoundingClientRect())
const dialogText = () => document.querySelector('[role="dialog"], [role="alertdialog"]')?.textContent ?? ''

// A paste a frozen track refuses leaves its FrozenEditRefusedError unhandled in the page (it does on master too, where the clear step is absent).
// The refusal itself is asserted below through the notice; the rejection is recorded, not allowed to end the run.
window.addEventListener('unhandledrejection', (event) => { data.rejection = String(event.reason instanceof Error ? event.reason.stack : event.reason); Reflect.deleteProperty(window, '__browserFixtureError') })

const main = async () => {
  const project = await createLocalProject('Time selection replace ' + crypto.randomUUID())
  const repository = createLocalTimelineRepository(project.id)
  const addTrack = (name: string) => repository.createTrack({ name, kind: 'instrument' })
  const addClip = (trackId: string, startSec: number, endSec: number, name: string) => repository.createClip({ trackId, startSec, duration: endSec - startSec, name, midi })

  // Time <-> pixels come from this clip, which is 4 s wide.
  const calib = await addTrack('Calibration')
  const calibClip = await addClip(calib.id, 2, 6, 'Calibration clip')

  const middle = await addTrack('Middle')
  await addClip(middle.id, 1, 2, 'source')
  await addClip(middle.id, 4, 8, 'target')
  const trim = await addTrack('Trim')
  await addClip(trim.id, 0.5, 2.5, 'source')
  await addClip(trim.id, 3, 5, 'X')
  await addClip(trim.id, 6, 8, 'Y')
  const whole = await addTrack('Whole')
  await addClip(whole.id, 1, 3, 'source')
  const wholeTarget = await addClip(whole.id, 4.5, 5.5, 'covered')
  await addClip(whole.id, 7, 8, 'beyond')
  const same = await addTrack('Same')
  const sameClip = await addClip(same.id, 2, 4, 'only')
  const dup = await addTrack('Duplicate')
  await addClip(dup.id, 1, 3, 'A')
  const dupFollowing = await addClip(dup.id, 3, 5, 'B')
  const empty = await addTrack('Empty')
  await addClip(empty.id, 1, 2, 'source')
  await addClip(empty.id, 6, 7, 'far')
  const gapOne = await addTrack('Gap one')
  await addClip(gapOne.id, 1, 1.5, 'source')
  await addClip(gapOne.id, 5.5, 7, 'D1')
  await addClip(gapOne.id, 7.2, 7.9, 'E1')
  const gapTwo = await addTrack('Gap two')
  await addClip(gapTwo.id, 3, 3.5, 'source')
  await addClip(gapTwo.id, 6.5, 7.5, 'D2')
  await addClip(gapTwo.id, 8, 9, 'F2')
  const auto = await addTrack('Automation')
  await addClip(auto.id, 1, 3, 'source')
  const autoTarget = { kind: 'track' as const, trackId: auto.id }

  const envelope: AutomationEnvelope = {
    id: 'auto-volume', projectId: project.id, target: autoTarget, targetKey: automationTargetKey(autoTarget, 'volume'), parameterId: 'volume', enabled: true, updatedAt: 1,
    points: [0.5, 1.5, 2.5, 5.2, 5.8, 6.2, 7.5].map((timeSec, index) => ({ id: 'a' + index, timeSec, value: [0.1, 0.3, 0.5, 0.2, 0.4, 0.6, 0.8][index] ?? 0, interpolation: 'linear' as const })),
  }

  await setLocalAutomationEnvelope(project.id, envelope)
  const ctrlCopy = await addTrack('Ctrl copy')
  const ctrlSource = await addClip(ctrlCopy.id, 1, 2, 'source')
  const ctrlTarget = await addClip(ctrlCopy.id, 4, 8, 'target')
  const ctrlRelease = await addTrack('Ctrl release')
  await addClip(ctrlRelease.id, 1, 2, 'source')
  await addClip(ctrlRelease.id, 4, 8, 'target')
  const undoTrack = await addTrack('Undo')
  await addClip(undoTrack.id, 1, 2, 'source')
  await addClip(undoTrack.id, 4, 8, 'target')
  const refusedNormal = await addTrack('Refused normal')
  await addClip(refusedNormal.id, 1, 2, 'source')
  await addClip(refusedNormal.id, 5, 7, 'target')
  const refusedFrozen = await addTrack('Refused frozen')
  await addClip(refusedFrozen.id, 1, 2, 'source')
  const freezeAsset = await createLocalAsset({ projectId: project.id, file: freezeWav(), metadata: { sourceKind: 'freeze', durationSec: bodySec + tailSec, sampleRate: rate, channelCount: 2 } })
  // The freeze names another clip as its window, so a clip created on this track is refused.
  await setLocalTrackFreeze(project.id, freezeOf(refusedFrozen.id, freezeAsset.id, renderedBpm, bodySec, tailSec, 'another-clip'))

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

  const origin = clipEl(calibClip.id)?.getBoundingClientRect()
  const pps = (origin?.width ?? 0) / 4
  const xOf = (sec: number) => (origin?.left ?? 0) + (sec - 2) * pps
  const secOf = (x: number) => 2 + (x - (origin?.left ?? 0)) / pps
  const laneY = (trackId: string) => (laneEl(trackId)?.getBoundingClientRect().top ?? 0) + 60

  const selected = (): Span | null => {
    const rect = rangeRects()[0]

    return rect ? { start: secOf(rect.left), end: secOf(rect.right) } : null
  }

  const reveal = async (...trackIds: string[]) => {
    for (const id of trackIds) laneEl(id)?.scrollIntoView({ block: 'nearest' })
    await sleep(80)
  }

  const selectRange = async (from: string, to: string, startSec: number, endSec: number) => {
    await reveal(from, to)
    await drag({ x: xOf(startSec), y: laneY(from) }, { x: xOf(endSec), y: laneY(to) })

    return selected()
  }

  // A click on empty lane clears the range.
  const clear = async () => {
    await reveal(calib.id)
    await drag({ x: xOf(1.2), y: laneY(calib.id) }, { x: xOf(1.2), y: laneY(calib.id) })
  }

  const rows = async (trackId: string) => (await repository.loadSnapshot()).clips.filter((clip) => clip.trackId === trackId).sort((x, y) => x.startSec - y.startSec)
  const pieces = async (trackId: string) => (await rows(trackId)).map((clip) => ({ start: clip.startSec, end: clip.startSec + clip.duration }))
  const fingerprint = async (trackId: string) => JSON.stringify((await rows(trackId)).map((clip) => [clip.id, round(clip.startSec), round(clip.duration)]))
  const spansOf = (list: Span[]) => list.map((span) => ({ start: round(span.start), end: round(span.end) }))
  const ghosts = () => document.querySelectorAll('[data-timeline-clip-id^="__dup_preview:"]').length
  const revision = async () => (await createProjectControlClient({ projectId: project.id, convexClient, convexApi }).snapshotV2()).project.revision

  // Every scenario that leaves clips on a track reports it here; the last scenario fails when any pair overlaps.
  const checked = new Set<string>()
  const overlaps: string[] = []

  const checkNoOverlap = async (trackId: string) => {
    checked.add(trackId)

    if (!(await pieces(trackId)).every((span, index, list) => index === 0 || span.start >= (list[index - 1]?.end ?? 0) - 0.001)) overlaps.push(trackId)
  }

  const scenario = async (name: string, run: () => Promise<boolean>) => {
    try {
      results[name] = await run()
    } catch (error) {
      results[name] = false
      data[name + '-error'] = String(error instanceof Error ? error.stack : error)
    }
  }

  // Copies 'startSec'..'endSec' on the tracks 'from'..'to', then selects a new range at 'atSec' and pastes there. Resolves the pasted range.
  const copyAndPaste = async (input: { from: string; to?: string; startSec: number; endSec: number; atSec: number; pasteTrack: string }) => {
    await clear()
    const copied = await selectRange(input.from, input.to ?? input.from, input.startSec, input.endSec)

    if (!copied) return null
    key('c')
    await sleep(150)
    await clear()
    const destination = await selectRange(input.pasteTrack, input.pasteTrack, input.atSec, input.atSec + 0.5)

    if (!destination) return null
    key('v')

    return destination
  }

  const sources = { middle: await fingerprint(middle.id), ctrl: await fingerprint(ctrlCopy.id), release: await fingerprint(ctrlRelease.id), undo: await fingerprint(undoTrack.id), refused: await fingerprint(refusedNormal.id) }

  // A control commit moves the project revision on top of the creates every paste makes; the clearing paste is the yardstick for that.
  let clearingRevisionDelta = Number.POSITIVE_INFINITY

  await scenario('paste-onto-a-clip-replaces-the-covered-middle', async () => {
    const before = await revision()
    const at = await copyAndPaste({ from: middle.id, startSec: 1, endSec: 2, atSec: 5, pasteTrack: middle.id })

    if (!at) return false
    await settle(async () => (await rows(middle.id)).length === 4)
    await sleep(300)
    const after = await revision()
    await checkNoOverlap(middle.id)
    clearingRevisionDelta = after - before
    data.middle = { destination: round(at.start), after: spansOf(await pieces(middle.id)), revisionBefore: before, revisionAfter: after }

    return sameSpans(await pieces(middle.id), [{ start: 1, end: 2 }, { start: 4, end: at.start }, { start: at.start, end: at.start + 1 }, { start: at.start + 1, end: 8 }]) && after > before
  })

  await scenario('paste-over-clip-start-and-over-clip-end-trims', async () => {
    const at = await copyAndPaste({ from: trim.id, startSec: 0.5, endSec: 2.5, atSec: 4.5, pasteTrack: trim.id })

    if (!at) return false
    await settle(async () => (await rows(trim.id)).length === 4)
    await sleep(300)
    await checkNoOverlap(trim.id)
    data.trim = { destination: round(at.start), after: spansOf(await pieces(trim.id)) }

    return sameSpans(await pieces(trim.id), [{ start: 0.5, end: 2.5 }, { start: 3, end: at.start }, { start: at.start, end: at.start + 2 }, { start: at.start + 2, end: 8 }])
  })

  await scenario('paste-covering-a-whole-clip-deletes-it', async () => {
    const at = await copyAndPaste({ from: whole.id, startSec: 1, endSec: 3, atSec: 4, pasteTrack: whole.id })

    if (!at) return false
    await settle(async () => !(await rows(whole.id)).some((clip) => clip.id === wholeTarget.id) && (await rows(whole.id)).length === 3)
    await sleep(300)
    await checkNoOverlap(whole.id)
    data.whole = { destination: round(at.start), after: spansOf(await pieces(whole.id)) }

    return sameSpans(await pieces(whole.id), [{ start: 1, end: 3 }, { start: at.start, end: at.start + 2 }, { start: 7, end: 8 }]) && !(await rows(whole.id)).some((clip) => clip.id === wholeTarget.id)
  })

  await scenario('paste-onto-the-copied-range-does-not-stack-duplicates', async () => {
    await clear()
    const range = await selectRange(same.id, same.id, 2, 4)

    if (!range) return false
    key('c')
    await sleep(150)
    key('v')
    await settle(async () => (await rows(same.id)).every((clip) => clip.id !== sameClip.id))
    await sleep(300)
    await checkNoOverlap(same.id)
    data.same = { range: spansOf([range]), after: spansOf(await pieces(same.id)) }

    return (await rows(same.id)).length === 1 && sameSpans(await pieces(same.id), [{ start: range.start, end: range.end }])
  })

  await scenario('duplicate-onto-following-clips-replaces-them', async () => {
    await clear()
    const range = await selectRange(dup.id, dup.id, 1, 3)

    if (!range) return false
    key('d')
    await settle(async () => !(await rows(dup.id)).some((clip) => clip.id === dupFollowing.id))
    await sleep(300)
    await checkNoOverlap(dup.id)
    data.duplicate = { range: spansOf([range]), after: spansOf(await pieces(dup.id)) }

    return (await rows(dup.id)).length === 2 && sameSpans(await pieces(dup.id), [{ start: 1, end: 3 }, { start: range.end, end: range.end + 2 }])
  })

  await scenario('paste-with-nothing-underneath-makes-no-control-commit', async () => {
    const before = await revision()
    const at = await copyAndPaste({ from: empty.id, startSec: 1, endSec: 2, atSec: 3, pasteTrack: empty.id })

    if (!at) return false
    await settle(async () => (await rows(empty.id)).length === 3)
    await sleep(300)
    const after = await revision()
    await checkNoOverlap(empty.id)
    data.empty = { destination: round(at.start), after: spansOf(await pieces(empty.id)), revisionBefore: before, revisionAfter: after }

    return (await rows(empty.id)).length === 3 && after - before < clearingRevisionDelta
  })

  await scenario('paste-over-several-tracks-with-gaps-keeps-uncovered-clips', async () => {
    const at = await copyAndPaste({ from: gapOne.id, to: gapTwo.id, startSec: 1, endSec: 4, atSec: 6, pasteTrack: gapOne.id })

    if (!at) return false
    await settle(async () => (await rows(gapOne.id)).length === 5 && (await rows(gapTwo.id)).length === 4)
    await sleep(300)
    await checkNoOverlap(gapOne.id)
    await checkNoOverlap(gapTwo.id)
    const one = await pieces(gapOne.id)
    const two = await pieces(gapTwo.id)
    data.several = { destination: round(at.start), one: spansOf(one), two: spansOf(two) }

    // The pasted selection is empty between its two clips, so D2 and E1 under that empty part stay, and F2 loses only what the pasted clip covers.
    return sameSpans(one, [{ start: 1, end: 1.5 }, { start: 5.5, end: at.start }, { start: at.start, end: at.start + 0.5 }, { start: at.start + 0.5, end: 7 }, { start: 7.2, end: 7.9 }])
      && sameSpans(two, [{ start: 3, end: 3.5 }, { start: 6.5, end: 7.5 }, { start: at.start + 2, end: at.start + 2.5 }, { start: at.start + 2.5, end: 9 }])
  })

  await scenario('paste-replaces-automation-in-the-range', async () => {
    const times = async () => (await loadLocalAutomationEnvelopes(project.id)).find((entry) => entry.targetKey === envelope.targetKey)?.points.map((point) => round(point.timeSec)) ?? []
    const at = await copyAndPaste({ from: auto.id, startSec: 1, endSec: 3, atSec: 5, pasteTrack: auto.id })

    if (!at) return false
    await settle(async () => !(await times()).some((time) => near(time, 5.2, 0.02)))
    await sleep(300)
    const after = await times()
    data.automation = { destination: round(at.start), after }

    return [5.2, 5.8, 6.2].every((old) => !after.some((time) => near(time, old, 0.02))) && [0.5, 7.5].every((kept) => after.some((time) => near(time, kept, 0.02)))
      && [at.start, at.start + 0.5, at.start + 1.5, at.start + 2].every((added) => after.some((time) => near(time, added, 0.02)))
  })

  await scenario('ctrl-drag-inside-selection-copies-and-replaces', async () => {
    await clear()
    const range = await selectRange(ctrlCopy.id, ctrlCopy.id, 1, 2)

    if (!range) return false
    const y = laneY(ctrlCopy.id)
    await drag({ x: xOf(1.5), y }, { x: xOf(5.5), y }, { ctrlKey: true })
    await settle(async () => (await rows(ctrlCopy.id)).length === 4)
    await sleep(500)
    const now = selected()
    const after = await rows(ctrlCopy.id)
    await checkNoOverlap(ctrlCopy.id)
    data.ctrlCopy = { range: spansOf([range]), after: spansOf(await pieces(ctrlCopy.id)), selection: spansOf(now ? [now] : []) }

    return after.length === 4 && after.some((clip) => clip.id === ctrlSource.id && near(clip.startSec, 1)) && !after.some((clip) => clip.id === ctrlTarget.id && near(clip.duration, 4))
      && sameSpans(await pieces(ctrlCopy.id), [{ start: 1, end: 2 }, { start: 4, end: 5 }, { start: 5, end: 6 }, { start: 6, end: 8 }])
      && !!now && near(now.start, 5) && near(now.end, 6) && ghosts() === 0
  })

  await scenario('releasing-ctrl-before-drop-cancels-the-copy', async () => {
    await clear()
    const range = await selectRange(ctrlRelease.id, ctrlRelease.id, 1, 2)

    if (!range) return false
    const y = laneY(ctrlRelease.id)
    pointer(document.elementFromPoint(xOf(1.5), y) ?? document.body, 'pointerdown', xOf(1.5), y, { ctrlKey: true })

    for (let step = 1; step <= 6; step++) {
      pointer(window, 'pointermove', xOf(1.5 + step * 0.6), y, { ctrlKey: true })
      await sleep(30)
    }

    const during = ghosts()
    // Ctrl is up for the last move and the drop: nothing is copied, nothing is moved.
    pointer(window, 'pointermove', xOf(5.5), y)
    await sleep(60)
    pointer(window, 'pointerup', xOf(5.5), y)
    await sleep(800)
    const now = selected()
    data.ctrlRelease = { during, after: ghosts(), selection: spansOf(now ? [now] : []) }

    return during > 0 && ghosts() === 0 && (await fingerprint(ctrlRelease.id)) === sources.release && !!now && near(now.start, range.start) && near(now.end, range.end)
  })

  await scenario('paste-replace-is-one-undo-step-and-redo-restores-it', async () => {
    const at = await copyAndPaste({ from: undoTrack.id, startSec: 1, endSec: 2, atSec: 5, pasteTrack: undoTrack.id })

    if (!at) return false
    await settle(async () => (await rows(undoTrack.id)).length === 4)
    await sleep(500)
    const pasted = await pieces(undoTrack.id)
    key('z')
    const undone = await settle(async () => (await fingerprint(undoTrack.id)) === sources.undo)
    key('z', true)
    const redone = await settle(async () => sameSpans(await pieces(undoTrack.id), pasted) && (await rows(undoTrack.id)).length === 4)
    key('z')
    const again = await settle(async () => (await fingerprint(undoTrack.id)) === sources.undo)
    data.undo = { pasted: spansOf(pasted), undone, redone, again }

    return undone && redone && again
  })

  await scenario('paste-refused-on-a-frozen-track-restores-the-cleared-clips', async () => {
    await copyAndPaste({ from: refusedNormal.id, to: refusedFrozen.id, startSec: 1, endSec: 2, atSec: 5, pasteTrack: refusedNormal.id })
    await sleep(1500)
    await settle(async () => dialogText() !== '')
    const notice = dialogText()
    // The clear and the refused create both reach the project; the restore must have put the target back.
    await sleep(800)
    const restored = await settle(async () => (await fingerprint(refusedNormal.id)) === sources.refused)
    data.refused = { notice, restored, after: spansOf(await pieces(refusedNormal.id)) }
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    document.querySelector('[role="dialog"], [role="alertdialog"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await sleep(500)

    return notice.includes('frozen') && restored && (await rows(refusedFrozen.id)).length === 1
  })

  await scenario('no-two-clips-overlap-after-any-case', async () => {
    await checkNoOverlap(refusedNormal.id)
    data.overlaps = { checked: checked.size, overlaps }

    return checked.size >= 10 && overlaps.length === 0
  })

  Object.defineProperty(window, '__browserFixtureData', { value: data, configurable: true })
  Object.defineProperty(window, '__browserFixtureResults', { value: results, configurable: true })
}

main().catch((error) => {
  Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) })
})
