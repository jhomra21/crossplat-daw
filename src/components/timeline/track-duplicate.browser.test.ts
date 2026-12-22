import { expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { runServedBrowserFixture } from '~/test-support/browser-fixture-test-support'

const truthSchema = z.object({
  tracks: z.array(z.object({ id: z.string(), name: z.string(), index: z.number(), volume: z.number(), pan: z.number(), muted: z.boolean(), soloed: z.boolean(), color: z.string().nullable(), kind: z.string(), groupId: z.string().nullable(), outputTargetId: z.string().nullable(), sends: z.array(z.json()) })),
  clips: z.array(z.object({ id: z.string(), trackId: z.string(), name: z.string(), startSec: z.number(), duration: z.number(), sourceAssetKey: z.string().nullable(), fades: z.json(), notes: z.json() })),
  effects: z.array(z.object({ targetId: z.string(), effect: z.string(), instanceId: z.string().nullable(), params: z.json(), index: z.number().nullable() })),
  automation: z.array(z.object({ target: z.object({ kind: z.string(), trackId: z.string().optional(), effectInstanceId: z.string().optional() }), parameterId: z.string(), targetKey: z.string(), points: z.array(z.object({ timeSec: z.number(), value: z.number() })) })),
})

type Truth = z.infer<typeof truthSchema>

type Browser = (...args: string[]) => Promise<string>

const ARTIFACTS = '/tmp/track-duplicate-2'

const names = (truth: Truth) => truth.tracks.map((track) => track.name)
const trackNamed = (truth: Truth, name: string) => truth.tracks.find((track) => track.name === name)
const clipsOf = (truth: Truth, trackId: string | undefined) => truth.clips.filter((clip) => clip.trackId === trackId).toSorted((left, right) => left.startSec - right.startSec)
const effectsOf = (truth: Truth, trackId: string | undefined) => truth.effects.filter((effect) => effect.targetId === trackId).toSorted((left, right) => left.effect.localeCompare(right.effect))
const automationOf = (truth: Truth, trackId: string | undefined) => truth.automation.filter((envelope) => envelope.target.trackId === trackId)
// An instrument row keeps its instance id inside its params; an effect row has its own.

const deviceInstanceIds = (effects: Truth['effects']) => effects.flatMap((effect) => effect.effect === 'instrument' ? [z.object({ instanceId: z.string() }).parse(effect.params).instanceId] : effect.instanceId ? [effect.instanceId] : [])

const same = <Value>(left: Value, right: Value) => JSON.stringify(left) === JSON.stringify(right)

// Everything the user does goes through Chromium's real input: a header is clicked, Ctrl+D and Ctrl+Z are real keys. The stored rows are only read.
const exercise = async (browser: Browser) => {
  const read = async () => truthSchema.parse(JSON.parse(JSON.parse(await browser('eval', '(async () => JSON.stringify(await window.__duplicateFixture.truth()))()'))))
  const evalBoolean = async (expression: string) => JSON.parse(JSON.parse(await browser('eval', `JSON.stringify(${expression})`))) === true

  // The driver waits for the stored rows to settle; the product code under test never polls.
  const settled = async (check: (truth: Truth) => boolean) => {
    for (let attempt = 0; attempt < 120; attempt++) {
      const truth = await read()

      if (check(truth)) return truth
      await Bun.sleep(50)
    }

    return read()
  }

  const tagHeader = (name: string, tag: string) => browser('eval', `[...document.querySelectorAll('[data-track-name]')].find((element) => element.textContent === ${JSON.stringify(name)})?.setAttribute('data-e2e', ${JSON.stringify(tag)})`)

  const headerSelected = (name: string) => evalBoolean(`(() => { const name = [...document.querySelectorAll('[data-track-name]')].find((element) => element.textContent === ${JSON.stringify(name)}); return name?.closest('.track-row-divider')?.className.includes('bg-timeline-surface-muted') === true })()`)

  await mkdir(ARTIFACTS, { recursive: true })
  const initial = await read()
  await browser('screenshot', `${ARTIFACTS}/1-before.png`)

  // Keys: click its header, then Ctrl+D.
  await tagHeader('Keys', 'keys-header')
  await browser('click', '[data-e2e="keys-header"]')
  await Bun.sleep(300)
  await browser('press', 'Control+d')
  const duplicated = await settled((truth) => truth.tracks.length === initial.tracks.length + 1 && truth.clips.length === initial.clips.length + 1 && truth.automation.length === initial.automation.length + 2)
  await Bun.sleep(300)
  const copySelected = await headerSelected('Keys 2')
  await browser('screenshot', `${ARTIFACTS}/2-after-duplicate.png`)

  // An edit of the copy must not reach the original.
  const copyTrack = trackNamed(duplicated, 'Keys 2')
  const copyCompressor = effectsOf(duplicated, copyTrack?.id).find((effect) => effect.effect === 'compressor')
  const copyClip = clipsOf(duplicated, copyTrack?.id)[0]

  if (copyTrack && copyCompressor?.instanceId && copyClip) {
    await browser('eval', `(async () => { await window.__duplicateFixture.editCopy(${JSON.stringify(copyTrack.id)}, ${JSON.stringify(copyCompressor.instanceId)}, ${JSON.stringify(copyClip.id)}); return true })()`)
  }

  const edited = await settled((truth) => clipsOf(truth, copyTrack?.id)[0]?.startSec === 9)

  // Undo removes the copy, redo brings it back.
  await browser('eval', 'document.activeElement?.blur()')
  await browser('press', 'Control+z')
  const undone = await settled((truth) => truth.tracks.length === initial.tracks.length && truth.clips.length === initial.clips.length && truth.automation.length === initial.automation.length)
  await browser('press', 'Control+Shift+z')
  const redone = await settled((truth) => truth.tracks.length === initial.tracks.length + 1 && truth.clips.length === initial.clips.length + 1 && truth.automation.length === initial.automation.length + 2)
  await browser('screenshot', `${ARTIFACTS}/3-after-redo.png`)

  // Audio: the copy shares the media asset.
  await tagHeader('Audio', 'audio-header')
  await browser('click', '[data-e2e="audio-header"]')
  await Bun.sleep(300)
  await browser('press', 'Control+d')
  const audioDuplicated = await settled((truth) => truth.tracks.length === redone.tracks.length + 1 && truth.clips.length === redone.clips.length + 2 && truth.automation.length === redone.automation.length + 1)

  // A selected clip is duplicated, and no track is.
  await browser('click', '[data-timeline-clip-id="midi"] [data-clip-title-bar]')
  await Bun.sleep(300)
  await browser('press', 'Control+d')
  const clipDuplicated = await settled((truth) => truth.clips.length > audioDuplicated.clips.length)
  await Bun.sleep(300)
  await browser('screenshot', `${ARTIFACTS}/4-clip-duplicate.png`)

  // A group: Ctrl+D on its header copies it with both children below the group's block. One Ctrl+Z removes all three, one redo brings them back.
  await tagHeader('Bus', 'bus-header')
  await browser('click', '[data-e2e="bus-header"]')
  await Bun.sleep(300)
  await browser('press', 'Control+d')
  const groupDuplicated = await settled((truth) => truth.tracks.length === clipDuplicated.tracks.length + 3)
  await Bun.sleep(300)
  const groupCopySelected = await headerSelected('Bus 2')
  await browser('screenshot', `${ARTIFACTS}/5-group-duplicate.png`)
  await browser('eval', 'document.activeElement?.blur()')
  await browser('press', 'Control+z')
  const groupUndone = await settled((truth) => truth.tracks.length === clipDuplicated.tracks.length)
  await browser('press', 'Control+Shift+z')
  const groupRedone = await settled((truth) => truth.tracks.length === clipDuplicated.tracks.length + 3)
  await browser('screenshot', `${ARTIFACTS}/6-group-redo.png`)

  return { initial, duplicated, edited, undone, redone, audioDuplicated, clipDuplicated, copySelected, groupDuplicated, groupCopySelected, groupUndone, groupRedone }
}

const verify = (run: Awaited<ReturnType<typeof exercise>>) => {
  const results: Record<string, boolean> = {}
  const check = (name: string, ok: boolean) => { results[name] = ok }
  const { initial, duplicated, edited, undone, redone, audioDuplicated, clipDuplicated, groupDuplicated, groupUndone, groupRedone } = run
  const original = trackNamed(duplicated, 'Keys')
  const copy = trackNamed(duplicated, 'Keys 2')
  const initialKeys = trackNamed(initial, 'Keys')

  check('copy-is-directly-below', same(names(duplicated), ['Track 1', 'Audio', 'Keys', 'Keys 2', 'Last', 'Bus', 'Child A', 'Child B']) && duplicated.tracks.every((track, index) => track.index === index))
  check('copy-header-is-selected', run.copySelected)
  check('copy-has-its-own-ids', copy !== undefined && copy.id !== original?.id
    && clipsOf(duplicated, copy.id).every((clip) => !initial.clips.some((other) => other.id === clip.id))
    && deviceInstanceIds(effectsOf(duplicated, copy.id)).length === 2
    && deviceInstanceIds(effectsOf(duplicated, copy.id)).every((id) => !deviceInstanceIds(effectsOf(duplicated, original?.id)).includes(id))
    && automationOf(duplicated, copy.id).every((envelope) => !automationOf(duplicated, original?.id).some((other) => other.targetKey === envelope.targetKey)))

  check('copy-clips-equal-the-original', clipsOf(duplicated, copy?.id).length === 1
    && same(clipsOf(duplicated, copy?.id).map(({ name, startSec, duration, sourceAssetKey, fades, notes }) => ({ name, startSec, duration, sourceAssetKey, fades, notes })), clipsOf(duplicated, original?.id).map(({ name, startSec, duration, sourceAssetKey, fades, notes }) => ({ name, startSec, duration, sourceAssetKey, fades, notes }))))

  check('copy-keeps-mix-and-color', copy !== undefined && original !== undefined
    && copy.volume === original.volume && copy.pan === original.pan && copy.muted === original.muted && copy.soloed === original.soloed && copy.color === original.color && copy.kind === original.kind)

  const strip = (effects: Truth['effects']) => effects.map(({ effect, params }) => ({ effect, params: effect === 'instrument' ? z.object({ kind: z.string(), params: z.json() }).parse(params).params : params }))
  const copyEffects = effectsOf(duplicated, copy?.id)
  check('copy-devices-equal-the-original', copyEffects.length === 2 && same(strip(copyEffects), strip(effectsOf(duplicated, original?.id))))

  const copyInstanceIds = new Set(copyEffects.flatMap((effect) => effect.instanceId ? [effect.instanceId] : []))
  const copyInstrumentInstance = copyEffects.flatMap((effect) => effect.effect === 'instrument' ? [z.object({ instanceId: z.string() }).parse(effect.params).instanceId] : [])[0]
  const copyEnvelopes = automationOf(duplicated, copy?.id)
  const compressorLane = copyEnvelopes.find((envelope) => envelope.parameterId === 'compressor.thresholdDb')
  const synthLane = copyEnvelopes.find((envelope) => envelope.parameterId.startsWith('synth-instrument:'))

  check('copy-automation-follows-the-copy', copyEnvelopes.length === 2
    && compressorLane?.target.effectInstanceId !== undefined && copyInstanceIds.has(compressorLane.target.effectInstanceId)
    && same(compressorLane.points, [{ timeSec: 0, value: -40 }, { timeSec: 4, value: -10 }])
    && synthLane !== undefined && copyInstrumentInstance !== undefined && synthLane.parameterId.includes(encodeURIComponent(copyInstrumentInstance)) && synthLane.parameterId.includes(encodeURIComponent(copy?.id ?? '')))

  const originalAfterEdit = {
    track: trackNamed(edited, 'Keys'), clips: clipsOf(edited, original?.id), effects: effectsOf(edited, original?.id), automation: automationOf(edited, original?.id),
  }

  check('original-is-unchanged-by-duplicating', same({ track: initialKeys, clips: clipsOf(initial, initialKeys?.id), effects: effectsOf(initial, initialKeys?.id), automation: automationOf(initial, initialKeys?.id) }, {
    track: original, clips: clipsOf(duplicated, original?.id), effects: effectsOf(duplicated, original?.id), automation: automationOf(duplicated, original?.id),
  }))

  const editedCopyCompressor = effectsOf(edited, copy?.id).find((effect) => effect.effect === 'compressor')
  check('copy-edit-applied', same(z.object({ thresholdDb: z.number() }).parse(editedCopyCompressor?.params).thresholdDb, -3) && clipsOf(edited, copy?.id)[0]?.startSec === 9)
  check('editing-the-copy-leaves-the-original', same(originalAfterEdit.effects, effectsOf(duplicated, original?.id)) && same(originalAfterEdit.clips, clipsOf(duplicated, original?.id)))

  const copyIds = new Set(duplicated.tracks.map((track) => track.id).filter((id) => !initial.tracks.some((track) => track.id === id)))
  check('undo-removes-the-copy', same(names(undone), names(initial)) && undone.clips.length === initial.clips.length && undone.effects.length === initial.effects.length && undone.automation.length === initial.automation.length
    && !undone.clips.some((clip) => copyIds.has(clip.trackId)) && !undone.effects.some((effect) => copyIds.has(effect.targetId)) && !undone.automation.some((envelope) => copyIds.has(envelope.target.trackId ?? '')))

  const redoneCopy = trackNamed(redone, 'Keys 2')
  check('redo-restores-the-copy', same(names(redone), ['Track 1', 'Audio', 'Keys', 'Keys 2', 'Last', 'Bus', 'Child A', 'Child B']) && clipsOf(redone, redoneCopy?.id).length === 1 && effectsOf(redone, redoneCopy?.id).length === 2 && automationOf(redone, redoneCopy?.id).length === 2
    && same(clipsOf(redone, redoneCopy?.id).map(({ startSec, notes }) => ({ startSec, notes })), clipsOf(duplicated, original?.id).map(({ startSec, notes }) => ({ startSec, notes }))))

  const audioCopy = trackNamed(audioDuplicated, 'Audio 2')
  const audioOriginalClips = clipsOf(audioDuplicated, trackNamed(audioDuplicated, 'Audio')?.id)
  check('audio-copy-shares-the-media-asset', same(names(audioDuplicated), ['Track 1', 'Audio', 'Audio 2', 'Keys', 'Keys 2', 'Last', 'Bus', 'Child A', 'Child B'])
    && clipsOf(audioDuplicated, audioCopy?.id).length === 2
    && clipsOf(audioDuplicated, audioCopy?.id).every((clip, index) => clip.sourceAssetKey !== null && clip.sourceAssetKey === audioOriginalClips[index]?.sourceAssetKey && clip.id !== audioOriginalClips[index]?.id))

  check('clip-selected-duplicate-copies-the-clip', clipDuplicated.tracks.length === audioDuplicated.tracks.length && clipDuplicated.clips.length === audioDuplicated.clips.length + 1)

  const groupNames = ['Track 1', 'Audio', 'Audio 2', 'Keys', 'Keys 2', 'Last', 'Bus', 'Child A', 'Child B', 'Bus 2', 'Child A 2', 'Child B 2']
  const groupCopy = trackNamed(groupDuplicated, 'Bus 2')
  const originalGroup = trackNamed(groupDuplicated, 'Bus')

  check('group-copy-takes-its-children-below-the-group', same(names(groupDuplicated), groupNames) && groupDuplicated.tracks.every((track, index) => track.index === index)
    && groupCopy !== undefined && originalGroup !== undefined && groupCopy.id !== originalGroup.id
    && ['Child A 2', 'Child B 2'].every((name) => trackNamed(groupDuplicated, name)?.groupId === groupCopy.id)
    && ['Child A', 'Child B'].every((name) => trackNamed(groupDuplicated, name)?.groupId === originalGroup.id))
  check('group-copy-is-selected', run.groupCopySelected)
  check('group-undo-removes-all-of-it', same(names(groupUndone), names(clipDuplicated)) && groupUndone.tracks.every((track) => track.groupId === null || track.groupId === trackNamed(groupUndone, 'Bus')?.id))

  const redoneGroup = trackNamed(groupRedone, 'Bus 2')
  check('group-redo-restores-all-of-it', same(names(groupRedone), groupNames)
    && redoneGroup !== undefined && ['Child A 2', 'Child B 2'].every((name) => trackNamed(groupRedone, name)?.groupId === redoneGroup.id))

  return results
}

test('Ctrl+D on a selected track header copies the track below it with its clips, devices and automation, and one Ctrl+Z removes it', async () => {
  let outcome: Record<string, boolean> = {}
  let captured: Awaited<ReturnType<typeof exercise>> | undefined

  await runServedBrowserFixture(new URL('./track-duplicate.browser-runtime.tsx', import.meta.url), {
    styled: true,
    viewport: { width: 1400, height: 1000 },
    interact: async (browser) => {
      captured = await exercise(browser)
      outcome = verify(captured)
      await browser('eval', `window.__browserFixtureResults = ${JSON.stringify(outcome)}`)
    },
  })

  if (captured) await writeFile(`${ARTIFACTS}/run.json`, JSON.stringify({ change: 'click a track header, press Ctrl+D, edit the copy, Ctrl+Z, Ctrl+Shift+Z, duplicate Audio, Ctrl+D with a clip selected, Ctrl+D on the Bus group, Ctrl+Z, Ctrl+Shift+Z', results: outcome, ...captured }, null, 2) + '\n')

  expect(Object.entries(outcome).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([])
  expect(Object.keys(outcome)).toHaveLength(18)
}, 300_000)
