// An import that has to wait (for the sample, the file picker or a new track) must not land in whatever project is open
// when the wait ends.
import 'fake-indexeddb/auto'
import { afterEach, expect, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'
import { AudioEngine } from '@daw-browser/audio-engine/audio-engine'
import type { Clip, Track } from '@daw-browser/timeline-core/types'

import { type InsertSampleInput, useTimelineClipImport } from '~/hooks/useTimelineClipImport'
import { useTimelineSelectionState } from '~/hooks/useTimelineSelectionState'
import { createLocalProject } from '~/lib/local-project-db'
import { installHermeticWindow } from '~/lib/test/hermetic-browser-environment'
import { installFakeOpfs, listFakeOpfsFiles } from '~/test-support/fake-opfs'
import { createAudioImportTransaction } from '~/lib/timeline-audio-import'
import type { HistoryEntry } from '~/lib/undo/types'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { toLocalTimelineTrack } from '~/lib/timeline-repository/track-row-adapter'

const noop = () => undefined
const baseClip: Clip = { id: '', name: 'Mine', startSec: 4, duration: 1, color: 'clip-audio' }
let teardown: Array<() => void> = []

afterEach(() => {
  for (const dispose of teardown.reverse()) dispose()
  teardown = []
})

const sample = {
  url: 'https://example.test/kick.wav',
  name: 'Kick',
  assetKey: 'asset:kick',
  sourceKind: 'url',
  duration: 1,
  source: { durationSec: 1, sampleRate: 44_100, channelCount: 1 },
} satisfies InsertSampleInput

const setup = async (seedTracks = 0, openId?: string) => {
  const first = await createLocalProject(`Import first ${crypto.randomUUID()}`)
  const second = await createLocalProject(`Import second ${crypto.randomUUID()}`)
  const repository = createLocalTimelineRepository(first.id)

  for (let index = 0; index < seedTracks; index++) await repository.createTrack({ index, kind: 'audio' })
  const seeded: Track[] = (await repository.loadSnapshot()).tracks.map(toLocalTimelineTrack)
  const [projectId, setProjectId] = createSignal(openId ?? first.id)
  const pushed: HistoryEntry[] = []
  const [tracks, setTracks] = createSignal(seeded)
  const notices: string[] = []
  let beforeTrack = async (_trackId: string) => {}
  let clipShown = () => {}
  let shownOnNewTrack: Clip[] = []

  const world = createRoot((dispose) => {
    teardown.push(dispose)
    const selection = useTimelineSelectionState({ projectId, tracks })

    const importer = useTimelineClipImport({
      audioEngine: new AudioEngine(),
      tracks,
      trackLayout: () => [],
      removeLocalTrack: (id) => { setTracks((current) => current.filter((track) => track.id !== id)) },
      insertLocalClip: () => { clipShown() },
      removeLocalClips: noop,
      selection,
      playheadSec: () => 0,
      projectId,
      mountedProjectGeneration: () => 1,
      userId: () => openId ? 'user' : undefined,
      timeSignature: () => ({ numerator: 4, denominator: 4 }),
      clipBuffers: {
        writer: { storeBuffer: noop, storeBuffers: noop, removeBuffer: noop },
        getBuffer: () => undefined,
        hasMedia: () => false,
        getMediaStatus: () => undefined,
        preload: async () => {},
        uploadToR2: async () => null,
      },
      getScrollElement: () => undefined,
      getFileInput: () => ({ click: noop }),
      bpm: () => 120,
      gridEnabled: () => false,
      gridDenominator: () => 4,
      pixelsPerSecond: () => 100,
      createTimelineTrack: async () => {
        const row = await createLocalTimelineRepository(projectId()).createTrack({ kind: 'audio' })
        await beforeTrack(row.id)
        const track = { ...toLocalTimelineTrack(row), clips: shownOnNewTrack }
        setTracks((current) => [...current, track])

        return track
      },
      removeCreatedCloudTrack: async () => {},
      historyPush: (entry) => { pushed.push(entry) },
      trackEdit: (edit) => edit,
      onLocalSaveFailed: noop,
      notify: (title, message) => { notices.push(`${title}: ${message}`) },
    })

    return { importer, selection }
  })

  flush()

  const stored = async (id: string) => (await createLocalTimelineRepository(id).loadSnapshot())

  const trackCount = async (id: string) => (await stored(id)).tracks.length
  // A new project starts with tracks of its own.
  const untouched = { first: await trackCount(first.id), second: await trackCount(second.id) }

  const openSecond = () => {
    setProjectId(second.id)
    setTracks([])
    flush()
  }

  return {
    ...world, first: first.id, second: second.id, pushed, tracks, stored, trackCount, untouched, openSecond, notices, seeded,
    holdNewTrack: (held: (trackId: string) => Promise<void>) => { beforeTrack = held },
    showOnNewTrack: (clip: Clip) => { shownOnNewTrack = [clip] },
    whenClipShown: (shown: () => void) => { clipShown = shown },
  }
}

test('a sample inserted just before a switch is not inserted into the other project', async () => {
  const world = await setup()
  const inserted = world.importer.handleInsertSample(sample)
  world.openSecond()
  await inserted

  expect((await world.stored(world.second)).clips).toEqual([])
  expect(await world.trackCount(world.second)).toBe(world.untouched.second)
  expect((await world.stored(world.first)).clips).toEqual([])
})

test('a switch while the sample track is being created removes that track', async () => {
  const world = await setup()
  world.holdNewTrack(async () => { world.openSecond() })
  await world.importer.handleInsertSample(sample)

  expect((await world.stored(world.second)).clips).toEqual([])
  expect((await world.stored(world.first)).clips).toEqual([])
  expect(await world.trackCount(world.first)).toBe(world.untouched.first)
})

test('a sample goes to the track selected when it was inserted', async () => {
  const world = await setup(2)
  const [target, other] = world.seeded.slice(-2)
  world.selection.setSelectedTrackId(target?.id ?? '')
  flush()
  const inserted = world.importer.handleInsertSample(sample)
  // One tick: the insert has started and is waiting for the sample.
  await Promise.resolve()
  world.selection.setSelectedTrackId(other?.id ?? '')
  flush()
  await inserted

  expect((await world.stored(world.first)).clips.map((clip) => clip.trackId)).toEqual([target?.id])
})

test('a file picked after a switch is not imported into the other project', async () => {
  const world = await setup()
  teardown.push(installHermeticWindow({
    clearTimeout,
    setTimeout,
    showOpenFilePicker: async () => {
      world.openSecond()

      return [{ getFile: async () => new File(['x'], 'kick.wav', { type: 'audio/wav' }) }]
    },
  }))
  await world.importer.handleAddAudio()

  expect(world.notices).toEqual(['Audio import canceled: The file was not imported because another project was opened.'])
  expect(await world.trackCount(world.second)).toBe(world.untouched.second)
  expect((await world.stored(world.second)).clips).toEqual([])
})

// The browser's input: its list of files is live, so clearing the value empties it.
const pickedInput = (file: File) => {
  let files = [file]

  return {
    get files() { return files },
    get value() { return files.length === 0 ? '' : file.name },
    set value(_value: string) { files = [] },
  }
}

test('the file input can take the same file again while the first import runs', async () => {
  const world = await setup()
  const input = pickedInput(midiFile())
  const imported = world.importer.handleFileInput(input)
  expect(input.value).toBe('')
  await imported

  expect((await world.stored(world.first)).clips).toHaveLength(1)
})

test('a dismissed file input forgets the project it was opened for', async () => {
  const world = await setup()
  teardown.push(installHermeticWindow({ clearTimeout, setTimeout }))
  await world.importer.handleAddAudio()
  world.importer.cancelFileInput()
  world.openSecond()
  await world.importer.handleFileInput(pickedInput(midiFile()))

  expect(world.notices).toEqual([])
  expect((await world.stored(world.second)).clips).toHaveLength(1)
})

test('a sample clip that saves after a switch keeps its undo step', async () => {
  const first = await createLocalProject(`Sample late ${crypto.randomUUID()}`)
  const track = toLocalTimelineTrack(await createLocalTimelineRepository(first.id).createTrack({ kind: 'audio' }))
  let open = first.id
  const pushed: Array<[string, string]> = []
  const shown: string[] = []

  const transaction = createAudioImportTransaction({
    project: {
      projectId: () => open,
      userId: () => undefined,
      bpm: () => 120,
      tracks: () => open === first.id ? [{ ...track, historyRef: 'history-ref' }] : [],
      isActiveProjectTrack: (projectId) => open === projectId,
    },
    clips: {
      buffers: {
        writer: { storeBuffer: noop, storeBuffers: noop, removeBuffer: noop },
        getBuffer: () => undefined,
        hasMedia: () => false,
        getMediaStatus: () => undefined,
        preload: async () => {},
      },
      insertLocalClip: (trackId) => { shown.push(trackId) },
      selectClip: noop,
      historyPush: (entry) => { pushed.push([entry.projectId, entry.type === 'clip-create' ? entry.data.trackRef : entry.type]) },
      pushTrackClipCreateHistory: noop,
    },
    cloud: { uploadToR2: async () => null },
    rollback: { removeLocalTrack: async () => {}, removeCloudTrack: async () => {} },
  })

  const created = transaction.createAudioSourceClip({ ...sample, trackId: track.id, startSec: 0, duration: 1 })
  open = 'local-elsewhere'
  await created

  expect(shown).toEqual([])
  expect(pushed).toEqual([[first.id, 'history-ref']])
})

// One track, one middle C of one beat.
const midiFile = () => new File([new Uint8Array([
  0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0, 96,
  0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 12, 0, 0x90, 60, 100, 96, 0x80, 60, 0, 0, 0xff, 0x2f, 0,
])], 'line.mid', { type: 'audio/midi' })

test('a MIDI import answered after a switch records the tracks it was imported onto', async () => {
  const cloud = `cloud-${crypto.randomUUID()}`
  const world = await setup(0, cloud)
  const realFetch = globalThis.fetch
  teardown.push(() => { globalThis.fetch = realFetch })
  globalThis.fetch = Object.assign(async () => {
    world.openSecond()

    return Response.json(['clip-1'])
  }, { preconnect: realFetch.preconnect })
  await world.importer.importFiles([midiFile()])

  expect(world.pushed.map((entry) => [entry.projectId, entry.type])).toEqual([[cloud, 'track-clip-create']])
})

// One mono 16-bit frame pair at 48 kHz.
const audioFile = () => {
  const bytes = new Uint8Array(48)
  const view = new DataView(bytes.buffer)
  const ascii = (offset: number, value: string) => { bytes.set(new TextEncoder().encode(value), offset) }

  ascii(0, 'RIFF')
  view.setUint32(4, 40, true)
  ascii(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 48_000, true)
  view.setUint32(28, 96_000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, 4, true)

  return new File([bytes], 'take.wav', { type: 'audio/wav' })
}

// A clip of the user's on a track of their own, that they drag onto the track an import has just made.
const seedClip = async (world: Awaited<ReturnType<typeof setup>>) => {
  const repository = createLocalTimelineRepository(world.first)
  const clip = await repository.createClip({ trackId: world.seeded[0]?.id ?? '', name: 'Mine', startSec: 0, duration: 1 })

  return { id: clip.id, dragTo: (trackId: string) => repository.moveClips([{ clipId: clip.id, trackId, startSec: 4 }]) }
}

const importInto = (abortDuringSave: () => void) => {
  const opfs = installFakeOpfs({
    failWrites: () => {
      abortDuringSave()

      return undefined
    },
  })

  teardown.push(opfs.restore)

  return opfs
}

test('a canceled import keeps the track it made when the user has moved a clip onto it', async () => {
  const world = await setup(1)
  const clip = await seedClip(world)
  let created = ''
  world.holdNewTrack(async (trackId) => {
    created = trackId
    await clip.dragTo(trackId)
  })
  const controller = new AbortController()
  importInto(() => controller.abort())
  const { outcomes } = await world.importer.importFiles([audioFile()], controller.signal)

  expect(outcomes.map((outcome) => outcome.status)).toEqual(['canceled'])
  const { clips, tracks } = await world.stored(world.first)
  expect(clips.map((row) => [row.id, row.trackId])).toEqual([[clip.id, created]])
  expect(tracks.some((track) => track.id === created)).toBe(true)
  expect(world.tracks().some((track) => track.id === created)).toBe(true)
})

test('a project switch while the track is made keeps it when the user has moved a clip onto it', async () => {
  const world = await setup(1)
  const clip = await seedClip(world)
  world.holdNewTrack(async (trackId) => {
    await clip.dragTo(trackId)
    world.openSecond()
  })
  await world.importer.handleInsertSample(sample)

  expect((await world.stored(world.first)).clips.map((row) => row.id)).toEqual([clip.id])
  expect(await world.trackCount(world.first)).toBe(world.untouched.first + 1)
})

test('a canceled import removes the track it made when nothing else is on it', async () => {
  const world = await setup()
  const controller = new AbortController()
  const opfs = importInto(() => controller.abort())
  await world.importer.importFiles([audioFile()], controller.signal)

  expect(await world.trackCount(world.first)).toBe(world.untouched.first)
  expect(listFakeOpfsFiles(opfs.root)).toEqual([])
})

test('an import canceled once its clip is saved takes back the clip and the track', async () => {
  const world = await setup()
  const controller = new AbortController()
  world.whenClipShown(() => controller.abort())
  importInto(noop)
  await world.importer.importFiles([audioFile()], controller.signal)

  expect((await world.stored(world.first)).clips).toEqual([])
  expect(await world.trackCount(world.first)).toBe(world.untouched.first)
  expect(world.pushed).toEqual([])
})

test('an import canceled once its clip is saved on an existing track leaves no clip and no undo step', async () => {
  const world = await setup(1)
  world.selection.setSelectedTrackId(world.seeded[0]?.id ?? '')
  flush()
  const controller = new AbortController()
  world.whenClipShown(() => controller.abort())
  importInto(noop)
  await world.importer.importFiles([audioFile()], controller.signal)

  expect((await world.stored(world.first)).clips).toEqual([])
  expect(world.pushed).toEqual([])
})

// The user's clip is on the new track before the import finishes: undoing the import must not take it along.
const dragOntoNewTrack = async () => {
  const world = await setup(1)
  const clip = await seedClip(world)
  world.holdNewTrack(async (trackId) => {
    await clip.dragTo(trackId)
    world.showOnNewTrack({ ...baseClip, id: clip.id })
  })

  return world
}

test('a sample import on a new track the user already uses undoes only its own clip', async () => {
  const world = await dragOntoNewTrack()
  await world.importer.handleInsertSample(sample)

  expect(world.pushed.map((entry) => entry.type)).toEqual(['clip-create'])
})

test('a MIDI import on a new track the user already uses undoes only its own clip', async () => {
  const world = await dragOntoNewTrack()
  await world.importer.importFiles([midiFile()])

  expect(world.pushed.map((entry) => entry.type)).toEqual(['clip-create'])
})

test('an import on a new track is one step with that track', async () => {
  const world = await setup()
  await world.importer.handleInsertSample(sample)
  await world.importer.importFiles([midiFile()])

  expect(world.pushed.map((entry) => entry.type)).toEqual(['track-clip-create', 'track-clip-create'])
})
