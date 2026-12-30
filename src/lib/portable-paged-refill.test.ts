import 'fake-indexeddb/auto'
import { expect, spyOn, test } from 'bun:test'
import { audioCoreContractVersion } from '@daw-browser/audio-core-contract'
import { audioCoreWasmAbiVersion, audioCoreWasmArtifactVersion, audioCoreWasmPagedAbiVersion } from '@daw-browser/audio-core-wasm'
import { assertPortableFrameSchedule, type PortableFrameSchedule } from '@daw-browser/audio-engine/portable-frame-scheduling'
import { resolveLiveMixerGraph } from '@daw-browser/audio-engine/live-mixer-runtime'
import { automationTargetKey, type AutomationEnvelope } from '@daw-browser/shared'
import {
  portableWasmPagedMaxChannels,
  portableWasmPagedPageFrames,
  portableWasmPagedSlotCount,
  type PortableWasmControlMessage,
  type PortableWasmPreparedSourceEvent,
  type PortableWasmStatusMessage,
} from '@daw-browser/audio-engine/portable-wasm-protocol'
import { portableWasmPagedPreparationCount, type PortableWasmBackendSelection } from '@daw-browser/audio-engine/wasm-audio-worklet-backend'
import type { LivePlaybackTransport } from '~/lib/live-playback-snapshot'
import { createPortableBrowserPlaybackController } from '~/lib/portable-browser-playback-controller'
import { editNotAppliedText } from '~/lib/engine-fault-text'
import type { RuntimeTrack } from '~/lib/timeline-runtime-types'

// The worklet's page table, as native/audio-core/src/audio_core_assets.cpp keeps it: a preparation pins every page of its
// source range until it is released, a write evicts an unpinned page when the table is full and fails when all are pinned,
// a preparation is released only once its sources have stopped and a source a table cut has faded over 6 ms, and a source table that names a released one is refused.
const sampleRate = 48_000
const clipCount = 30

// Holds the next call that passes until it is opened: the refresh that makes it is then in flight for as long as a test needs.
const createGate = () => {
  let armed: { entered: () => void; opened: Promise<void> } | undefined

  return {
    holdNext: () => {
      const opened = Promise.withResolvers<void>()
      const held = { entered: false, open: () => opened.resolve() }
      armed = { entered: () => { held.entered = true }, opened: opened.promise }

      return held
    },
    pass: async () => {
      const held = armed
      armed = undefined
      held?.entered()
      await held?.opened
    },
  }
}

const createPinningSession = () => {
  const pages = new Map<string, number>()
  const preparations = new Map<number, { keys: string[]; start: number; end: number }>()
  let sources: readonly PortableWasmPreparedSourceEvent[] = []
  const fadeEnds = new Map<number, number>()
  const refusedTables: number[] = []
  const tableFailures: string[] = []
  const preparationGate = createGate()
  const sourceGate = createGate()
  let recordingStatus: ((message: PortableWasmStatusMessage) => void) | undefined
  let inputsOpened = 0
  const writeFailures: string[] = []
  let publishFailures = 0
  let nextPreparationId = 1
  let mostPreparations = 0
  let positionFrame = 0
  let epoch = 1
  let publication: { frame: number; swap: () => void } | undefined

  // The map is in least recently used order, as the table's access sequence is.
  const touch = (key: string, pinned: number) => {
    const pins = pages.get(key) ?? 0

    pages.delete(key)
    pages.set(key, pins + pinned)
  }

  const applySources = (events: readonly PortableWasmPreparedSourceEvent[]) => {
    const missing = events.find((event) => !preparations.has(event.preparationId))

    if (tableFailures.length > 0) throw new Error(tableFailures.shift())

    if (missing) {
      refusedTables.push(missing.preparationId)
      throw new Error('Portable playback sources-replaced was rejected (missing-preparation).')
    }

    const outside = events.find((event) => {
      const range = preparations.get(event.preparationId)

      return !range || event.sourceOffsetFrame < range.start || event.sourceOffsetFrame + event.sourceFrameCount > range.end
    })

    if (outside) throw new Error(`Source at ${outside.sourceOffsetFrame} is outside its prepared range.`)

    const kept = new Set(events.map((event) => event.preparationId))

    for (const source of sources) {
      if (!kept.has(source.preparationId) && source.startFrame <= positionFrame && source.stopFrame > positionFrame) fadeEnds.set(source.preparationId, positionFrame + 288)
    }

    sources = events
  }

  let transportPosition: ((message: Extract<PortableWasmStatusMessage, { type: 'transport-position' }>) => void) | undefined

  return {
    writeFailures,
    refusedTables,
    failNextTables: (...messages: readonly string[]) => { tableFailures.push(...messages) },
    // How far the sources the worklet holds reach, and how many preparations it holds for sources that have stopped.
    sources: () => sources,
    preparationCount: () => preparations.size,
    mostPreparations: () => mostPreparations,
    sourcesEnd: () => Math.max(...sources.map((source) => source.stopFrame)),
    expiredPreparations: () => [...preparations.keys()].filter((id) => !sources.some((source) => source.preparationId === id && source.stopFrame > positionFrame)).length,
    // Preparations no source of the table plays from.
    unusedPreparations: () => [...preparations.keys()].filter((id) => !sources.some((source) => source.preparationId === id)).length,
    holdNextPreparation: preparationGate.holdNext,
    holdNextSource: sourceGate.holdNext,
    inputsOpened: () => inputsOpened,
    failNextPublish: () => { publishFailures += 1 },
    pagedCapabilities: {
      pagedAbi: audioCoreWasmPagedAbiVersion,
      pageFrames: portableWasmPagedPageFrames,
      slotCount: portableWasmPagedSlotCount,
      maxChannels: portableWasmPagedMaxChannels,
      preparationCount: portableWasmPagedPreparationCount,
    },
    residentPageCount: () => pages.size,
    connectInput: () => {
      inputsOpened += 1

      return () => undefined
    },
    dispose: () => undefined,
    markActive: () => undefined,
    onFault: () => () => true,
    onRecordingStatus: (listener: typeof recordingStatus) => {
      recordingStatus = listener

      return () => true
    },
    onTransportPosition: (listener: typeof transportPosition) => {
      transportPosition = listener

      return () => true
    },
    postRecordingControl: (message: PortableWasmControlMessage) => {
      if (message.type === 'recording-capture-configure') {
        recordingStatus?.({ version: 2, type: 'recording-capture-applied', generation: message.generation, sessionId: message.sessionId, action: 'configured', frame: positionFrame })
      }
    },
    prepareGraph: async () => undefined,
    publishGraph: async (_revision: number, options?: { publicationFrame?: number; sources?: { prepared: readonly PortableWasmPreparedSourceEvent[] } }) => {
      if (options?.publicationFrame !== undefined && options.publicationFrame < positionFrame) throw new Error('Portable playback graph-published was late.')

      if (publishFailures > 0) {
        publishFailures -= 1
        throw new Error('publish refused')
      }

      const { publicationFrame, sources: published } = options ?? {}

      if (!published) return

      if (publicationFrame === undefined) return applySources(published.prepared)
      // The worklet swaps the graph and its sources at the seam and answers then.
      const swapped = Promise.withResolvers<void>()
      publication = { frame: publicationFrame, swap: () => {
        try {
          applySources(published.prepared)
          swapped.resolve()
        } catch (error) { swapped.reject(error) }
      } }

      return swapped.promise
    },
    positionFrame: () => positionFrame,
    awaitsSeam: () => publication !== undefined,
    registerAsset: async () => ({ status: 'registered' as const, handle: { slot: 0, generation: 1 } }),
    installSchedule: async (schedule: PortableFrameSchedule) => { assertPortableFrameSchedule(schedule) },
    scheduleSources: async () => undefined,
    registerPagedAsset: async () => ({ status: 'registered' as const, handle: { slot: 0, generation: 1 } }),
    writeAssetPage: async (assetId: string, _generation: number, pageIndex: number) => {
      const key = `${assetId}:${pageIndex}`

      if (!pages.has(key) && pages.size >= portableWasmPagedSlotCount) {
        const evictable = [...pages].find(([, pins]) => pins === 0)

        if (!evictable) {
          writeFailures.push(key)

          return { status: 'capacity-exceeded' as const }
        }

        pages.delete(evictable[0])
      }

      touch(key, 0)

      return { status: 'written' as const }
    },
    prepareAssetRange: async (assetId: string, _generation: number, sourceOffsetFrame: number, sourceFrameCount: number) => {
      await preparationGate.pass()

      // A request for more than a page is a source's range; the others ask whether one page is resident.
      if (sourceFrameCount > portableWasmPagedPageFrames) await sourceGate.pass()
      const first = Math.floor(sourceOffsetFrame / portableWasmPagedPageFrames)
      const last = Math.floor((sourceOffsetFrame + sourceFrameCount - 1) / portableWasmPagedPageFrames)
      const keys = Array.from({ length: last - first + 1 }, (_, index) => `${assetId}:${first + index}`)
      const missing = keys.findIndex((key) => !pages.has(key))

      if (missing !== -1) return { status: 'missing-page' as const, firstMissingPage: first + missing }

      if (preparations.size >= portableWasmPagedPreparationCount) return { status: 'capacity-exceeded' as const, firstMissingPage: undefined }

      for (const key of keys) touch(key, 1)
      const id = nextPreparationId
      nextPreparationId += 1
      preparations.set(id, { keys, start: sourceOffsetFrame, end: sourceOffsetFrame + sourceFrameCount })
      mostPreparations = Math.max(mostPreparations, preparations.size)

      return { status: 'prepared' as const, preparationId: id }
    },
    schedulePreparedSources: async () => undefined,
    replaceSources: async (_revision: number, _epoch: number, _ordinary: readonly { sequence: number }[], prepared: readonly PortableWasmPreparedSourceEvent[]) => { applySources(prepared) },
    releaseAssetPreparation: async (preparationId: number) => {
      const preparation = preparations.get(preparationId)

      if (!preparation) return 'stale-preparation' as const

      if ((fadeEnds.get(preparationId) ?? 0) > positionFrame || sources.some((source) => source.preparationId === preparationId && source.stopFrame > positionFrame)) return 'asset-in-use' as const

      for (const key of preparation.keys) pages.set(key, (pages.get(key) ?? 1) - 1)
      preparations.delete(preparationId)

      return 'released' as const
    },
    // A new epoch clears the core's sources, so every preparation has ended.
    setTransport: async (nextEpoch: number) => {
      if (nextEpoch === epoch) return
      epoch = nextEpoch
      sources = []
      fadeEnds.clear()
    },
    emitPosition: (frame: number, sequence: number) => {
      positionFrame = frame

      if (publication && publication.frame <= frame) {
        publication.swap()
        publication = undefined
      }

      transportPosition?.({ version: 2, type: 'transport-position', sessionId: 1, epoch, sequence, running: true, frame })
    },
  }
}

const descriptor = (assetId: string, readPageStarts: number[], fileRate = sampleRate) => ({
  identity: `descriptor:${assetId}`,
  durationSec: 90,
  frameCount: 90 * fileRate,
  sampleRate: fileRate,
  channelCount: 1,
  readPages: async function* (options: { startFrame?: number; endFrame?: number } = {}) {
    const startFrame = options.startFrame ?? 0
    const endFrame = options.endFrame ?? 90 * fileRate

    for (let frame = startFrame; frame < endFrame; frame += portableWasmPagedPageFrames) {
      const frameCount = Math.min(portableWasmPagedPageFrames, endFrame - frame)
      readPageStarts.push(frame)
      yield { startFrame: frame, frameCount, sampleRate: fileRate, channelCount: 1, planes: [new Float32Array(frameCount)] }
    }
  },
})

const context: AudioContext = Object.assign(Object.create(null), { sampleRate })

const selected: PortableWasmBackendSelection = {
  selected: true,
  capability: {
    available: true,
    artifact: {
      bytes: new ArrayBuffer(0),
      module: new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])),
      manifest: {
        version: audioCoreWasmArtifactVersion,
        abiVersion: audioCoreWasmAbiVersion,
        pagedAbi: audioCoreWasmPagedAbiVersion,
        contractVersion: audioCoreContractVersion,
        contractHash: 'test',
        fixedMemory: true,
        memoryBytes: 1,
        sha256: 'test',
        wasmUrl: 'test',
      },
    },
    sharedQueue: 'available',
  },
}

// The 30-track fixture: every clip plays a 90 s file for 60 s, clip n starting n seconds into the file. `fileCount` files are
// shared round robin, each clip starting as far in as the clips before it on its file; the fixture itself has one.
const thirtyTrackCompilation = (transport: LivePlaybackTransport, fileCount = 1, bpm = 120, own?: readonly RuntimeTrack[], automationEnvelopes: readonly AutomationEnvelope[] = [], fileRate = sampleRate) => {
  const fileIds = Array.from({ length: fileCount }, (_, index) => `shared-file-${index}`)

  const tracks: readonly RuntimeTrack[] = own ?? Array.from({ length: clipCount }, (_, index) => ({
    id: `audio-${index}`,
    kind: 'audio',
    name: `Audio ${index}`,
    volume: 1,
    clips: [{
      id: `clip-${index}`,
      name: `Clip ${index}`,
      color: '#fff',
      startSec: 0,
      duration: 60,
      bufferOffsetSec: Math.floor(index / fileCount),
      sourceAssetKey: fileIds[index % fileCount],
    }],
  }))

  return {
    supported: true as const,
    snapshot: {
      revision: 1,
      bpm,
      transport,
      tracks,
      assets: fileIds.map((assetId) => ({ assetId, source: { durationSec: 90, sampleRate: fileRate, channelCount: 1 } })),
      mixer: {
        graph: resolveLiveMixerGraph(tracks, {}),
        fx: { masterFxInstances: [], trackFx: {} },
        automationEnvelopes,
        sidechainRoutes: [],
      },
    },
  }
}

const startTransport: LivePlaybackTransport = { state: 'playing', playheadSec: 0, loopEnabled: false, loopStartSec: 0, loopEndSec: 0 }
const noLoop = { loopEnabled: false, loopStartSec: 0, loopEndSec: 0 }

const startPlayback = async (input: { fileCount?: number; fileRate?: number; transport?: LivePlaybackTransport; tracks?: readonly RuntimeTrack[]; automationEnvelopes?: readonly AutomationEnvelope[]; audioContext?: AudioContext; tracksInputs?: boolean } = {}) => {
  const session = createPinningSession()
  const faults: string[] = []
  const notices: string[] = []
  const compileGate = createGate()
  let compiles = 0
  let bpm = 120
  let automationEnvelopes = input.automationEnvelopes
  let inputs = {}

  const controller = createPortableBrowserPlaybackController({
    compileSnapshot: async (transport) => {
      compiles += 1
      await compileGate.pass()

      return thirtyTrackCompilation(transport, input.fileCount, bpm, input.tracks, automationEnvelopes, input.fileRate)
    },
    compileInputs: input.tracksInputs ? () => inputs : undefined,
    fingerprintSnapshot: (snapshot) => String(snapshot.bpm),
    getAudioContext: () => input.audioContext ?? context,
    scheduleHorizonSec: 30,
    resolveSource: async (clip) => descriptor(clip.sourceAssetKey ?? 'missing', [], input.fileRate),
    backend: { createPlaybackSession: async () => session },
    createRecordingWriter: () => ({ ready: Promise.resolve(), write: () => undefined, finalize: async () => ({ capturedFrames: 0 }), abort: async () => undefined, terminate: () => undefined }),
    select: async () => selected,
    reportFault: (message, options) => (options?.retainPlayback ? notices : faults).push(message),
  })

  await expect(controller.start(input.transport ?? startTransport)).resolves.toBe('started')
  let sequence = 0

  // Reports the playhead as the worklet does, every sampleRate / 20 rendered frames, from `fromSec` for `seconds` of audio; the session refreshes on each report.
  // Returns how far the scheduled sources reach past the playhead at the tightest report.
  const play = async (fromSec: number, seconds: number) => {
    let tightest = Number.POSITIVE_INFINITY

    for (let step = 1; step <= seconds * 20; step += 1) {
      const frame = fromSec * sampleRate + step * sampleRate / 20
      sequence += 1
      session.emitPosition(frame, sequence)
      await controller.refreshSchedule()
      tightest = Math.min(tightest, session.sourcesEnd() - frame)
    }

    return tightest
  }

  // A seek starts a new epoch, whose reports count from one again.
  const restartReports = () => { sequence = 0 }

  const seek = async (sec: number) => {
    await expect(controller.seek(sec, noLoop)).resolves.toBe('started')
    restartReports()
  }

  const report = async (frame: number) => {
    sequence += 1
    session.emitPosition(frame, sequence)
    await Bun.sleep(0)
  }

  // Reports on until the publication an adoption waits for has reached its seam.
  const throughSeam = async <T>(adopting: Promise<T>) => {
    let settled = false
    void adopting.then(() => { settled = true }, () => { settled = true })

    while (!settled) {
      if (session.awaitsSeam()) await report(session.positionFrame() + sampleRate / 20)
      else await Bun.sleep(0)
    }

    return adopting
  }

  const adopt = (loop = noLoop) => throughSeam(controller.adoptSchedule(loop))

  // Plays from `fromFrame` until a refresh is held (while it prepares its sources, unless said otherwise), and leaves it there. The reports go on as the worklet's
  // do: nothing waits for the refresh.
  const playIntoRefresh = async (fromFrame: number, hold = session.holdNextPreparation) => {
    const held = hold()
    let frame = fromFrame

    while (!held.entered) {
      expect(frame - fromFrame, 'no refresh began').toBeLessThan(60 * sampleRate)
      frame += sampleRate / 20
      await report(frame)
    }

    const windowEnd = session.sourcesEnd()

    return {
      held,
      windowEnd,
      frame: () => frame,
      playOn: async (toFrame: number) => {
        while (frame < toFrame) {
          frame += sampleRate / 20
          await report(frame)
        }
      },
      finish: async () => {
        held.open()

        return controller.refreshSchedule()
      },
    }
  }

  return { session, faults, notices, controller, loop: input.transport ?? startTransport, play, report, throughSeam, adopt, playIntoRefresh, holdNextCompile: compileGate.holdNext, seek, restartReports, compiles: () => compiles, setBpm: (value: number) => { bpm = value; inputs = {} },
    setAutomation: (envelopes: readonly AutomationEnvelope[]) => { automationEnvelopes = envelopes; inputs = {} } }
}

const expectContinuous = (playing: Awaited<ReturnType<typeof startPlayback>>, tightestFrames: number) => {
  expect({
    faults: playing.faults,
    writeFailures: playing.session.writeFailures,
    outranScheduled: tightestFrames <= 0,
    withinPageTable: playing.session.residentPageCount() <= portableWasmPagedSlotCount,
  }).toEqual({ faults: [], writeFailures: [], outranScheduled: false, withinPageTable: true })
}

// Every clip needs pages from its own offset on, so the pages of a window are the window plus the 29 s spread of the offsets.
// A window that fills the page table at startup leaves no page free for the next one while its sources still play.
test('30 clips of one file keep playing past the first window because each window leaves room for the next', async () => {
  const playing = await startPlayback()

  try { expectContinuous(playing, await playing.play(0, 55)) } finally { playing.controller.dispose() }
}, 30_000)

// A window the page table cannot extend until a source stops frees nothing before then: a retry on every report would
// compile the project again for the same refusal.
test('a refresh the page table cannot take is not tried again until a source stops', async () => {
  const playing = await startPlayback({ fileCount: 2, transport: { ...startTransport, loopEnabled: true, loopStartSec: 3, loopEndSec: 13 } })

  try {
    const compilesBefore = playing.compiles()
    expectContinuous(playing, await playing.play(0, 55))
    expect(playing.compiles() - compilesBefore).toBeLessThan(100)
  } finally { playing.controller.dispose() }
}, 60_000)

test('30 clips spread over two files keep playing past the first window', async () => {
  const playing = await startPlayback({ fileCount: 2 })

  try { expectContinuous(playing, await playing.play(0, 55)) } finally { playing.controller.dispose() }
}, 30_000)

test('a seek to a region no page was written for keeps playing past its first window', async () => {
  const playing = await startPlayback()

  try {
    await playing.play(0, 5)
    await playing.seek(30)
    expectContinuous(playing, await playing.play(30, 28))
  } finally { playing.controller.dispose() }
}, 30_000)

// A seek on a stopped transport rebuilds its window in a page table an earlier adoption may still hold pinned: an adoption that
// failed after preparing keeps its preparations for the resubmit, which only a running transport's reports ever make.
test('a seek on a stopped transport is not refused for pages a failed adoption left pinned', async () => {
  const playing = await startPlayback({ fileCount: 2, transport: { ...startTransport, state: 'paused' } })

  try {
    playing.setBpm(121)
    playing.session.failNextPublish()
    await expect(playing.controller.adoptSchedule(noLoop)).resolves.toBe('failed')
    await playing.seek(45)
    expect({ faults: playing.faults, writeFailures: playing.session.writeFailures }).toEqual({ faults: [], writeFailures: [] })
  } finally { playing.controller.dispose() }
}, 30_000)

test('a loop keeps playing across its jump back, for longer than the whole file', async () => {
  const playing = await startPlayback({ transport: { ...startTransport, loopEnabled: true, loopStartSec: 0, loopEndSec: 20 } })

  try { expectContinuous(playing, await playing.play(0, 100)) } finally { playing.controller.dispose() }
}, 30_000)

test('a loop much shorter than a window keeps playing through many wraps', async () => {
  const playing = await startPlayback({ transport: { ...startTransport, loopEnabled: true, loopStartSec: 4, loopEndSec: 11 } })

  try { expectContinuous(playing, await playing.play(0, 100)) } finally { playing.controller.dispose() }
}, 60_000)

// Long clips beside a row of one-second clips of the same file: one of the short ones ends every second, so one always ends
// while a refresh that takes longer than that is in flight.
const endingClips: readonly RuntimeTrack[] = [
  { id: 'long', kind: 'audio', name: 'Long', volume: 1, clips: Array.from({ length: 4 }, (_, index) => ({
    id: `long-${index}`, name: 'Long', color: '#fff', startSec: index * 80, duration: 80, sourceAssetKey: 'shared-file-0',
  })) },
  { id: 'short', kind: 'audio', name: 'Short', volume: 1, clips: Array.from({ length: 320 }, (_, index) => ({
    id: `short-${index}`, name: 'Short', color: '#fff', startSec: index, duration: 1, sourceAssetKey: 'shared-file-0',
  })) },
]

const audioTrack = (id: string, clips: readonly { startSec: number; duration: number }[]): RuntimeTrack => ({
  id, kind: 'audio', name: id, volume: 1,
  clips: clips.map((clip, index) => ({ ...clip, id: `${id}-${index}`, name: id, color: '#fff', sourceAssetKey: 'shared-file-0' })),
})

const expectPlaying = (playing: Awaited<ReturnType<typeof startPlayback>>) => {
  expect({ faults: playing.faults, refusedTables: playing.session.refusedTables, writeFailures: playing.session.writeFailures, active: playing.controller.isActive() })
    .toEqual({ faults: [], refusedTables: [], writeFailures: [], active: true })
}

test('a clip that ends while a refresh is in flight leaves the refresh its preparation', async () => {
  const playing = await startPlayback({ tracks: endingClips })

  try {
    const refresh = await playing.playIntoRefresh(0)
    await refresh.playOn(refresh.frame() + 1.2 * sampleRate)
    expect(refresh.frame()).toBeLessThan(refresh.windowEnd)
    expect(await refresh.finish()).toBe('started')
    expectPlaying(playing)
    expect(playing.session.sourcesEnd()).toBeGreaterThan(refresh.windowEnd)
    await playing.controller.refreshSchedule()
    await refresh.playOn(refresh.frame() + sampleRate / 20)
    expect(playing.session.expiredPreparations()).toBe(0)
  } finally { playing.controller.dispose() }
}, 30_000)

test('a refresh that outlasts its window refreshes again from the playhead and playback goes on', async () => {
  const playing = await startPlayback({ tracks: endingClips })

  try {
    const refresh = await playing.playIntoRefresh(0)
    await refresh.playOn(refresh.windowEnd + sampleRate / 2)
    expect(await refresh.finish()).toBe('started')
    expectPlaying(playing)
    expect(playing.session.sourcesEnd()).toBeGreaterThan(refresh.frame())
    await refresh.playOn(refresh.frame() + sampleRate / 20)
    expect(playing.session.expiredPreparations()).toBe(0)
  } finally { playing.controller.dispose() }
}, 30_000)

test('refreshes that are slow every time play a whole project and keep no preparation of a clip that ended', async () => {
  const playing = await startPlayback({ tracks: endingClips })

  try {
    let frame = 0
    let windows = 0

    while (frame < 250 * sampleRate) {
      const refresh = await playing.playIntoRefresh(frame)
      await refresh.playOn(refresh.frame() + 1.2 * sampleRate)
      expect(await refresh.finish()).toBe('started')
      await refresh.playOn(refresh.frame() + sampleRate / 20)
      expectPlaying(playing)
      expect(playing.session.expiredPreparations()).toBe(0)
      frame = refresh.frame()
      windows += 1
    }

    expect(windows).toBeGreaterThan(8)
  } finally { playing.controller.dispose() }
}, 60_000)

test('a pause during a refresh whose clip ended keeps the session, and Play goes on from it', async () => {
  const playing = await startPlayback({ tracks: endingClips })

  try {
    const refresh = await playing.playIntoRefresh(0)
    await refresh.playOn(refresh.frame() + 1.2 * sampleRate)
    await playing.controller.pause(refresh.frame() / sampleRate)
    await refresh.finish()
    expect({ faults: playing.faults, refusedTables: playing.session.refusedTables, prepared: playing.controller.isPrepared() }).toEqual({ faults: [], refusedTables: [], prepared: true })
    await expect(playing.controller.start({ ...startTransport, playheadSec: refresh.frame() / sampleRate })).resolves.toBe('started')
    expectPlaying(playing)
  } finally { playing.controller.dispose() }
}, 30_000)

// The audio thread grants the range whatever the page did meanwhile, and pins its pages until it is released. A grant the page
// drops is counted by no later window: that window then writes over pages it needs itself, or cannot be written at all.
test('a pause while a refresh waits for the range of a source leaves nothing pinned, and Play goes on', async () => {
  const playing = await startPlayback({ tracks: endingClips })

  try {
    const refresh = await playing.playIntoRefresh(0, playing.session.holdNextSource)
    await playing.controller.pause(refresh.frame() / sampleRate)
    await refresh.finish()
    await playing.seek(0)
    expect(playing.session.unusedPreparations()).toBe(0)
    await expect(playing.controller.start(startTransport)).resolves.toBe('started')
    playing.restartReports()
    expectContinuous(playing, await playing.play(0, 55))
    expectPlaying(playing)
  } finally { playing.controller.dispose() }
}, 30_000)

test('a seek during a refresh whose clip ended plays the target and frees the old window', async () => {
  const playing = await startPlayback({ tracks: endingClips })

  try {
    const refresh = await playing.playIntoRefresh(0)
    await refresh.playOn(refresh.frame() + 1.2 * sampleRate)
    const seeking = playing.controller.seek(40, noLoop)
    await refresh.finish()
    expect(await seeking).toBe('started')
    playing.restartReports()
    expectPlaying(playing)
    expect(playing.session.expiredPreparations()).toBe(0)
    expectContinuous(playing, await playing.play(40, 20))
  } finally { playing.controller.dispose() }
}, 30_000)

test('a loop that wraps during a refresh keeps playing', async () => {
  const playing = await startPlayback({ tracks: endingClips, transport: { ...startTransport, loopEnabled: true, loopStartSec: 0, loopEndSec: 4 } })

  try {
    const refresh = await playing.playIntoRefresh(0)
    await refresh.playOn(refresh.frame() + 4.5 * sampleRate)
    expect(await refresh.finish()).toBe('started')
    await refresh.playOn(refresh.frame() + sampleRate / 20)
    expectPlaying(playing)
    expect(playing.session.sourcesEnd()).toBeGreaterThan(refresh.frame())
    expect(playing.session.expiredPreparations()).toBe(0)
  } finally { playing.controller.dispose() }
}, 30_000)

test('an edit made during a refresh whose clip ended is adopted after it', async () => {
  const playing = await startPlayback({ tracks: endingClips })

  try {
    const refresh = await playing.playIntoRefresh(0)
    playing.setBpm(121)
    const adopting = playing.controller.adoptSchedule(noLoop)
    await refresh.playOn(refresh.frame() + 1.2 * sampleRate)
    // The edit stops this refresh from extending the graph that plays; the adoption brings the next window.
    await refresh.finish()
    expect(await playing.throughSeam(adopting)).toBe('adopted')
    expectPlaying(playing)
    await refresh.playOn(refresh.frame() + sampleRate / 2)
    expect(playing.session.expiredPreparations()).toBe(0)
  } finally { playing.controller.dispose() }
}, 30_000)

// An edit stops the refresh, which extends only the graph that plays, so an edit adopted late finds the old window played out:
// - the adoption compiles a window from the playhead back to the old end, and a volume ramp in it ends before it starts;
// - every resubmit stands further past that end, so none of them can succeed;
// - the adopted window is measured from the old end and covers nothing ahead of the playhead.
test('an edit adopted after the old window has played out is heard, with a volume ramp under the playhead', async () => {
  const target: AutomationEnvelope['target'] = { kind: 'track', trackId: 'long' }

  const ramp: AutomationEnvelope = {
    id: 'ramp', projectId: 'project', target, targetKey: automationTargetKey(target, 'volume'), parameterId: 'volume', enabled: true, updatedAt: 0,
    points: [{ id: 'from', timeSec: 0, value: 0.2, interpolation: 'linear' }, { id: 'to', timeSec: 300, value: 0.8, interpolation: 'linear' }],
  }

  const playing = await startPlayback({ tracks: endingClips, automationEnvelopes: [ramp] })

  try {
    const windowEnd = playing.session.sourcesEnd()
    playing.setBpm(121)
    let frame = 0

    while (frame <= windowEnd + sampleRate / 2) {
      frame += sampleRate / 20
      await playing.report(frame)
    }

    expect(playing.session.sourcesEnd()).toBe(windowEnd)
    expect(await playing.adopt()).toBe('adopted')
    expect(playing.session.sourcesEnd() - frame).toBeGreaterThan(5 * sampleRate)
    expectPlaying(playing)
  } finally { playing.controller.dispose() }
}, 30_000)

// How an edit the session refuses can fail the listener:
// - the refresh compiles the edited project, finds a graph it does not play, and extends nothing: the music runs out;
// - the same during a take, whose recording goes on over silence;
// - the exhausted retries are reported as an engine fault, so the host stops a transport that still plays;
// - the refusal's reason is lost, so the log cannot say what to fix;
// - the edit stays out after the cause is gone, or the old content comes back after the edit went in.
for (const recording of [false, true]) {
  test(`an edit refused until its retries run out leaves the old content playing${recording ? ' under a take' : ''}, and the next adoption carries it`, async () => {
    const playing = await startPlayback({ tracks: endingClips, audioContext: recordingContext })
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = spyOn(console, 'error').mockImplementation(() => undefined)

    try {
      if (recording) await playing.controller.startRecording({ appSessionId: 'take', stream: recordingStream, layout: 'mono', inputChannel: 0, gain: 1, polarity: 1, monitoring: false, punchStartFrame: 0 })

      for (let refusal = 0; refusal < 9; refusal += 1) playing.session.failNextPublish()
      playing.setBpm(121)
      expect(await playing.adopt()).toBe('failed')
      let tightest = Number.POSITIVE_INFINITY

      // A task between reports lets each attempt end within the wait of the next, as it does in a browser.
      for (let step = 1; step <= 60 * 20; step += 1) {
        await playing.report(step * sampleRate / 20)
        tightest = Math.min(tightest, playing.session.sourcesEnd() - step * sampleRate / 20)
      }

      expect({ ranOut: tightest <= 0, active: playing.controller.isActive(), recording: playing.controller.isRecording(), notices: playing.notices, faults: playing.faults })
        .toEqual({ ranOut: false, active: true, recording, notices: [editNotAppliedText], faults: [] })
      expect(warn).toHaveBeenCalledTimes(8)
      expect(error.mock.calls).toEqual([[expect.stringMatching(/^\[portable-playback\] defect: .*publish refused/)]])
      expect(await playing.adopt()).toBe('adopted')
      expectContinuous(playing, await playing.play(60, 20))
    } finally {
      warn.mockRestore()
      error.mockRestore()
      playing.controller.dispose()
    }
  }, 60_000)
}

// How an edit can miss its seam or arrive wrong when the window is prepared before the seam is chosen:
// - the seam is chosen first, and page reads longer than its lead make every publication late;
// - the window is prepared from one frame and plays from another: a source reads outside its prepared range, or starts
//   before the seam, or at the wrong place in its file after a loop jump in between;
// - the ranges are prepared twice, as when a resampled file's end moves by a frame with its start, or those of clips that ended in between are never released;
// - the loop jumps in between and the edit takes the loop away: the ranges prepared for the old place hold the room the new ones need;
// - the reads outlast the window they cover, and the edit installs a stub that runs out before a refresh can extend it;
// - the window starts from the last one that fit and shrinks a little with every edit until nothing fits.
const adoptAcrossReads = async (playing: Awaited<ReturnType<typeof startPlayback>>, fromSec: number, readSec: number, loop: Pick<LivePlaybackTransport, 'loopEnabled' | 'loopStartSec' | 'loopEndSec'> = playing.loop) => {
  const held = playing.session.holdNextPreparation()
  playing.setBpm(121)
  const adopting = playing.controller.adoptSchedule(loop)

  for (let turn = 0; turn < 50 && !held.entered; turn += 1) await Bun.sleep(0)
  expect(held.entered).toBe(true)

  for (let step = 1; step <= readSec * 20; step += 1) await playing.report((fromSec + step / 20) * sampleRate)
  held.open()

  return playing.throughSeam(adopting)
}

test('page reads that take longer than the seam lead do not make the edit late', async () => {
  const playing = await startPlayback({ tracks: endingClips })

  try {
    await playing.report(0.5 * sampleRate)
    expect(await adoptAcrossReads(playing, 0.5, 1.2)).toBe('adopted')
    const seam = Math.min(...playing.session.sources().map((source) => source.startFrame))
    const position = 1.7 * sampleRate
    // The seam covers the publish alone: the lead of a session's first adoption, 80 ms.
    expect({ early: seam <= position, lead: seam - position }).toEqual({ early: false, lead: 3_856 })
    // Every clip reads on from where it is at the seam.
    expect(playing.session.sources().filter((source) => source.startFrame === seam).map((source) => source.sourceOffsetFrame).toSorted((a, b) => a - b))
      .toEqual([seam - sampleRate, seam])
    await playing.report(seam + sampleRate / 10)
    expect({ expired: playing.session.expiredPreparations(), held: playing.session.preparationCount() }).toEqual({ expired: 0, held: playing.session.sources().length })
    expectPlaying(playing)
  } finally { playing.controller.dispose() }
}, 30_000)

// The end of a resampled source moves by a frame with its start: ranges prepared to the exact end would be prepared again.
test('ranges prepared before the seam serve files at another sample rate', async () => {
  const tracks: readonly RuntimeTrack[] = Array.from({ length: 20 }, (_, index) => ({
    id: `resampled-${index}`, kind: 'audio', name: 'Resampled', volume: 1,
    clips: [{ id: `resampled-clip-${index}`, name: 'Resampled', color: '#fff', startSec: 0, duration: 60, bufferOffsetSec: index * 0.100_007, sourceAssetKey: `shared-file-${index}` }],
  }))

  const playing = await startPlayback({ tracks, fileCount: tracks.length, fileRate: 44_100 })

  try {
    // From this frame the ends of three clips round up at the seam.
    await playing.report(0.5 * sampleRate + 5)
    const before = playing.session.preparationCount()
    expect(await adoptAcrossReads(playing, 0.5, 0.35)).toBe('adopted')
    expect(playing.session.mostPreparations() - before).toBe(tracks.length)
    expectPlaying(playing)
  } finally { playing.controller.dispose() }
}, 30_000)

test('an edit whose page reads span a loop jump plays on at the right place in the loop', async () => {
  const loop = { loopEnabled: true, loopStartSec: 1, loopEndSec: 3 }
  const playing = await startPlayback({ tracks: endingClips.slice(0, 1), transport: { ...startTransport, ...loop } })

  try {
    await playing.report(2.5 * sampleRate)
    expect(await adoptAcrossReads(playing, 2.5, 1)).toBe('adopted')
    const [first, second] = playing.session.sources()
    const seam = 3.5 * sampleRate + 3_856
    expect({ start: first?.startFrame, offset: first?.sourceOffsetFrame, stop: first?.stopFrame, nextStart: second?.startFrame, nextOffset: second?.sourceOffsetFrame })
      .toEqual({ start: seam, offset: seam - 2 * sampleRate, stop: 5 * sampleRate, nextStart: 5 * sampleRate, nextOffset: sampleRate })
    expectPlaying(playing)
  } finally { playing.controller.dispose() }
}, 30_000)

test('an edit that turns the loop off while the playhead jumps back has room for the ranges it needs there', async () => {
  const loop = { loopEnabled: true, loopStartSec: 0, loopEndSec: 20 }
  // The four ranges prepared for the tail before the jump serve nothing after it: while they are held, two are missing.
  const head = Array.from({ length: 27 }, (_, index) => audioTrack(`head-${index}`, [{ startSec: 0, duration: 10 }]))
  const tail = Array.from({ length: 4 }, (_, index) => audioTrack(`tail-${index}`, [{ startSec: 10, duration: 50 }]))
  const tracks = [...head, ...tail]
  const playing = await startPlayback({ tracks, transport: { ...startTransport, ...loop } })
  const warn = spyOn(console, 'warn').mockImplementation(() => undefined)

  try {
    expectContinuous(playing, await playing.play(0, 19.9))
    expect(playing.session.preparationCount()).toBe(tail.length + tracks.length)
    expect(await adoptAcrossReads(playing, 19.9, 0.3, noLoop)).toBe('adopted')
    // The head reads on from where the jump put the playhead, and the tail from its start.
    expect(playing.session.sources().map((source) => source.sourceOffsetFrame).toSorted((a, b) => b - a))
      .toEqual([...head.map(() => 0.2 * sampleRate + 3_856), ...tail.map(() => 0)])
    await playing.report(20.6 * sampleRate)
    expect(playing.session.expiredPreparations()).toBe(0)
    expectPlaying(playing)
  } finally {
    warn.mockRestore()
    playing.controller.dispose()
  }
}, 30_000)

test('page reads that outlast half their window refuse the edit instead of installing a stub', async () => {
  const playing = await startPlayback({ fileCount: 30 })
  const warn = spyOn(console, 'warn').mockImplementation(() => undefined)

  try {
    const before = playing.session.sources()
    playing.setBpm(121)
    expect(await adoptAcrossReads(playing, 0, 2)).toBe('failed')
    expect(playing.session.sources()).toEqual(before)
    expect(playing.faults).toEqual([])
  } finally {
    warn.mockRestore()
    playing.controller.dispose()
  }
}, 30_000)

test('edits in quick succession do not wear the window down', async () => {
  const playing = await startPlayback({ fileCount: 15 })

  try {
    const windows: number[] = []

    for (let edit = 1; edit <= 25; edit += 1) {
      // Past the seam of the edit before, whose old sources hold their ranges until then.
      await playing.report(edit * sampleRate / 5)
      playing.setBpm(120 + edit)
      expect(await playing.adopt()).toBe('adopted')
      windows.push((playing.session.sourcesEnd() - edit * sampleRate / 5) / sampleRate)
    }

    expect(Math.min(...windows)).toBeGreaterThan((windows[0] ?? 0) / 2)
    expectPlaying(playing)
  } finally { playing.controller.dispose() }
}, 30_000)

// The attempt a refused edit keeps for its resubmit holds pages the refresh does not count: with a table this full the
// refresh would write into pinned pages, fault, and end the playback the refusal was meant to keep.
for (const fileCount of [1, 2, 3, 4]) {
  test(`a refused edit leaves the page table to the refresh of the old content, with 30 clips of ${fileCount} files`, async () => {
    const playing = await startPlayback({ fileCount })
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = spyOn(console, 'error').mockImplementation(() => undefined)

    try {
      for (let refusal = 0; refusal < 9; refusal += 1) playing.session.failNextPublish()
      playing.setBpm(121)
      await playing.adopt()
      let tightest = Number.POSITIVE_INFINITY

      for (let step = 1; step <= 40 * 20; step += 1) {
        await playing.report(step * sampleRate / 20)
        tightest = Math.min(tightest, playing.session.sourcesEnd() - step * sampleRate / 20)
      }

      expect({ ranOut: tightest <= 0, active: playing.controller.isActive(), faults: playing.faults, writeFailures: playing.session.writeFailures })
        .toEqual({ ranOut: false, active: true, faults: [], writeFailures: [] })
    } finally {
      warn.mockRestore()
      error.mockRestore()
      playing.controller.dispose()
    }
  }, 60_000)
}

// The search for a window that fits starts from the last one that did. How that can go wrong:
// - it starts from the full horizon after all, and compiles the project many times for every refresh of a dense section;
// - it never grows again, and a quiet section after a dense one is refreshed as often as the dense one;
// - the window that plays is a few milliseconds up to a loop's end: twice that is too short to try, or runs out at once;
// - it starts at or below what is left of the old window, and the refresh finds no extension;
// - a report that comes long after the old window ended takes that time off the search, and its length goes below zero.
test('a dense section is refreshed with few compiles, and the window grows again after it', async () => {
  const target: AutomationEnvelope['target'] = { kind: 'track', trackId: 'long' }
  // Every window compile asks once whether the lane is on.
  let compiles = 0

  const lane: AutomationEnvelope = {
    id: 'lane', projectId: 'project', target, targetKey: automationTargetKey(target, 'volume'), parameterId: 'volume', updatedAt: 0,
    get enabled() {
      compiles += 1

      return true
    },
    points: Array.from({ length: 2_000 }, (_, index) => ({ id: `p${index}`, timeSec: index / 100, value: index % 2 === 0 ? 0.4 : 0.6, interpolation: 'linear' as const })),
  }

  const playing = await startPlayback({ tracks: endingClips, automationEnvelopes: [lane] })

  try {
    await playing.report(sampleRate / 20)
    compiles = 0
    const snapshots = playing.compiles()
    expectContinuous(playing, await playing.play(0.05, 15))
    const refreshes = playing.compiles() - snapshots
    expect(refreshes).toBeGreaterThan(5)
    expect(compiles / refreshes).toBeLessThan(5)
    expectContinuous(playing, await playing.play(15.05, 45))
    expect(playing.session.sourcesEnd() - 60.05 * sampleRate).toBeGreaterThan(5 * sampleRate)
    const quiet = playing.compiles()
    expectContinuous(playing, await playing.play(60.05, 60))
    expect(playing.compiles() - quiet).toBeLessThan(6)
  } finally { playing.controller.dispose() }
}, 60_000)

const flatVolume = (value: number): AutomationEnvelope => {
  const target: AutomationEnvelope['target'] = { kind: 'track', trackId: 'audio-0' }

  return { id: 'lane', projectId: 'project', target, targetKey: automationTargetKey(target, 'volume'), parameterId: 'volume', updatedAt: 0, enabled: true,
    points: [{ id: 'a', timeSec: 0, value, interpolation: 'linear' }, { id: 'b', timeSec: 60, value, interpolation: 'linear' }] }
}

test('refreshes of a project nobody edited compile no new snapshot, also after a seek', async () => {
  const playing = await startPlayback({ tracksInputs: true })

  try {
    expectContinuous(playing, await playing.play(0, 30))
    await playing.seek(5)
    expectContinuous(playing, await playing.play(5, 30))
    expect(playing.compiles()).toBe(1)
  } finally { playing.controller.dispose() }
})

test('an edit is never extended before it is adopted, and the refreshes after it continue the edited project', async () => {
  const playing = await startPlayback({ tracksInputs: true })

  try {
    expectContinuous(playing, await playing.play(0, 5))
    playing.setBpm(90)
    const end = playing.session.sourcesEnd()
    await playing.play(5, (end / sampleRate) - 5.1)
    expect(playing.session.sourcesEnd()).toBe(end)
    expect(await playing.adopt()).toBe('adopted')
    const from = playing.session.positionFrame() / sampleRate
    const compiles = playing.compiles()
    expectContinuous(playing, await playing.play(from, 30))
    expect(playing.compiles()).toBe(compiles)
  } finally { playing.controller.dispose() }
})

test('an edit made while an adoption compiles is compiled by the next refresh, not taken for the content that plays', async () => {
  const playing = await startPlayback({ tracksInputs: true })

  try {
    expectContinuous(playing, await playing.play(0, 1))
    playing.setBpm(90)
    const held = playing.holdNextCompile()
    const adopting = playing.controller.adoptSchedule(noLoop)

    while (!held.entered) await Bun.sleep(0)
    // The compile that is held reads this too, but the project it was asked for is the one before it.
    playing.setAutomation([flatVolume(0.25)])
    held.open()
    expect(await playing.throughSeam(adopting)).toBe('adopted')
    const compiles = playing.compiles()
    expectContinuous(playing, await playing.play(playing.session.positionFrame() / sampleRate, 30))
    expect(playing.compiles()).toBe(compiles + 1)
  } finally { playing.controller.dispose() }
})

test('a change the session takes live reaches the next refresh, and later refreshes reuse it', async () => {
  const playing = await startPlayback({ tracksInputs: true, automationEnvelopes: [flatVolume(1)] })
  const install = spyOn(playing.session, 'installSchedule')

  try {
    playing.setAutomation([flatVolume(0.25)])
    expectContinuous(playing, await playing.play(0, 30))
    expect(install.mock.calls.length).toBeGreaterThan(1)

    for (const [schedule] of install.mock.calls) {
      const values = schedule.events.flatMap((event) => 'value' in event ? [event.value] : [])
      expect(values).toContain(0.25)
      expect(values).not.toContain(1)
    }

    expect(playing.compiles()).toBe(2)
  } finally { playing.controller.dispose() }
})

test('a new session for the same project compiles its own snapshot', async () => {
  const playing = await startPlayback({ tracksInputs: true })

  try {
    playing.controller.dispose()
    expect(await playing.controller.start(startTransport)).toBe('started')
    expect(playing.compiles()).toBe(2)
  } finally { playing.controller.dispose() }
})

test('an edit on a transport paused just before the end of its loop is adopted', async () => {
  const loop = { loopEnabled: true, loopStartSec: 0, loopEndSec: 60 }
  const playing = await startPlayback({ tracks: endingClips, transport: { ...startTransport, ...loop, state: 'paused' } })
  const warn = spyOn(console, 'warn').mockImplementation(() => undefined)

  try {
    await expect(playing.controller.seek(59.96, loop)).resolves.toBe('started')
    playing.restartReports()
    playing.setBpm(121)
    expect(await playing.adopt(loop)).toBe('adopted')
    expect(playing.session.sourcesEnd() - 59.96 * sampleRate).toBeGreaterThanOrEqual(sampleRate)
  } finally {
    warn.mockRestore()
    playing.controller.dispose()
  }
}, 30_000)

test('a refresh just before the end of a loop reaches well past the jump, and the next ones reach further', async () => {
  const loop = { loopEnabled: true, loopStartSec: 0, loopEndSec: 60 }
  const playing = await startPlayback({ tracks: endingClips, transport: { ...startTransport, ...loop } })

  try {
    await expect(playing.controller.seek(59.96, loop)).resolves.toBe('started')
    playing.restartReports()
    expect(playing.session.sourcesEnd()).toBe(60 * sampleRate)
    await playing.controller.refreshSchedule()
    await playing.report(59.985 * sampleRate)
    await playing.controller.refreshSchedule()
    expect(playing.session.sourcesEnd() - 60 * sampleRate).toBeGreaterThanOrEqual(sampleRate)
    expectContinuous(playing, await playing.play(60, 10))
    expect(playing.session.sourcesEnd() - 70 * sampleRate).toBeGreaterThan(5 * sampleRate)
  } finally { playing.controller.dispose() }
}, 30_000)

test('a report long after a short window ended refreshes from there', async () => {
  const target: AutomationEnvelope['target'] = { kind: 'track', trackId: 'long' }

  const lane: AutomationEnvelope = {
    id: 'lane', projectId: 'project', target, targetKey: automationTargetKey(target, 'volume'), parameterId: 'volume', updatedAt: 0, enabled: true,
    points: Array.from({ length: 6_000 }, (_, index) => ({ id: `p${index}`, timeSec: index / 100, value: index % 2 === 0 ? 0.4 : 0.6, interpolation: 'linear' as const })),
  }

  const playing = await startPlayback({ tracks: endingClips, automationEnvelopes: [lane] })

  try {
    expectContinuous(playing, await playing.play(0, 5))
    await playing.report(40 * sampleRate)
    expect(await playing.controller.refreshSchedule()).toBe('started')
    expectPlaying(playing)
    expect(playing.session.sourcesEnd()).toBeGreaterThan(40 * sampleRate)
    expectContinuous(playing, await playing.play(40, 5))
  } finally { playing.controller.dispose() }
}, 30_000)

test('a stop during a refresh whose clip ended reports nothing', async () => {
  const playing = await startPlayback({ tracks: endingClips })
  const refresh = await playing.playIntoRefresh(0)
  await refresh.playOn(refresh.frame() + 1.2 * sampleRate)
  playing.controller.dispose()
  await refresh.finish()
  await Bun.sleep(0)
  expect({ faults: playing.faults, refusedTables: playing.session.refusedTables, active: playing.controller.isActive() }).toEqual({ faults: [], refusedTables: [], active: false })
}, 30_000)

test('a refresh whose rollback fails too logs both errors', async () => {
  const playing = await startPlayback({ tracks: endingClips })
  const logged = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    const refresh = await playing.playIntoRefresh(0)
    playing.session.failNextTables('first failure', 'rollback failure')
    expect(await refresh.finish()).toBe('unavailable')
    expect(logged.mock.calls.map((call) => call.map((part) => part instanceof Error ? part.message : part)))
      .toEqual([['[portable-playback] schedule refresh failed', 'first failure', 'and its rollback failed', 'rollback failure']])
    expect(playing.faults).toHaveLength(1)
  } finally {
    logged.mockRestore()
    playing.controller.dispose()
  }
}, 30_000)

const recordingContext: AudioContext = Object.assign(Object.create(null), { sampleRate, createMediaStreamSource: () => ({ disconnect: () => undefined }) })

const recordingStream: MediaStream = Object.assign(Object.create(null), {
  getAudioTracks: () => [{ readyState: 'live', getSettings: () => ({ channelCount: 1 }), addEventListener: () => undefined, removeEventListener: () => undefined }],
})

// Forty clips that end while the refresh compiles, thirty of them followed by another: together more preparations than the
// session holds.
const crowdedClips = Array.from({ length: 40 }, (_, index) => audioTrack(`track-${index}`, [
  { startSec: 0, duration: 26.5 }, ...index < 30 ? [{ startSec: 30, duration: 30 }] : [],
]))

const startTake = (playing: Awaited<ReturnType<typeof startPlayback>>) => playing.controller.startRecording({
  appSessionId: 'take', stream: recordingStream, layout: 'mono', inputChannel: 0, gain: 1, polarity: 1, monitoring: false, punchStartFrame: 0,
}).then(() => 'recording', (error: Error) => error.message)

// A take runs in raw frames and keeps the loop it starts with. How an edit of the loop can get into it:
// - the adoption took the loop before the take began, and publishes it while the take runs, whether it still prepares or
//   already waits for its seam;
// - the adoption begins while the take is being admitted, and the check has already passed;
// - a refused edit hides the new loop from the check, which then reads the snapshot the session holds;
// - the check refuses more than that: an edit that leaves the loop alone, or a loop edit that begins once the take runs.
const wholeLoop = { loopEnabled: true, loopStartSec: 0, loopEndSec: 40 }
const loopChanging = 'Portable recording is unavailable while the loop changes.'

const playWithRefusedEdit = async () => {
  const playing = await startPlayback({ tracks: endingClips, audioContext: recordingContext })
  await playing.report(sampleRate / 20)
  playing.session.failNextPublish()
  playing.setBpm(121)
  expect(await playing.adopt()).toBe('failed')

  return playing
}

for (const stage of ['prepares its window', 'waits for its seam']) {
  test(`a take is refused while an edit of the loop ${stage}`, async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
    const playing = await playWithRefusedEdit()

    try {
      const held = playing.session.holdNextPreparation()
      // Another edit than the refused one, so nothing it prepared is used again.
      playing.setBpm(122)
      const adopting = playing.controller.adoptSchedule(wholeLoop)

      while (!held.entered) await Bun.sleep(0)

      if (stage === 'waits for its seam') {
        held.open()

        while (!playing.session.awaitsSeam()) await Bun.sleep(0)
      }

      expect(await startTake(playing)).toBe(loopChanging)
      held.open()
      expect(await playing.throughSeam(adopting)).toBe('adopted')
      expect(playing.controller.isRecording()).toBe(false)
      expectPlaying(playing)
    } finally {
      warn.mockRestore()
      playing.controller.dispose()
    }
  }, 30_000)
}

test('a take is refused when an edit of the loop begins while it is admitted', async () => {
  const playing = await startPlayback({ tracks: endingClips, audioContext: recordingContext })

  try {
    await playing.report(sampleRate / 20)
    const held = playing.holdNextCompile()
    const take = startTake(playing)

    while (!held.entered) await Bun.sleep(0)
    playing.setBpm(121)
    const adopting = playing.controller.adoptSchedule(wholeLoop)
    await Bun.sleep(0)
    playing.setBpm(120)
    held.open()
    expect(await take).toBe(loopChanging)
    expect(await playing.throughSeam(adopting)).toBe('adopted')
  } finally { playing.controller.dispose() }
}, 30_000)

test('a take begins beside an edit that leaves the loop alone, and keeps its loop off through a later edit of the loop', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
  const playing = await playWithRefusedEdit()

  try {
    const held = playing.session.holdNextPreparation()
    playing.setBpm(122)
    const adopting = playing.controller.adoptSchedule(noLoop)

    while (!held.entered) await Bun.sleep(0)
    expect(await startTake(playing)).toBe('recording')
    held.open()
    expect(await playing.throughSeam(adopting)).toBe('adopted')
    playing.setBpm(123)
    expect(await playing.adopt({ ...wholeLoop, loopEndSec: 2 })).toBe('adopted')
    // Past the loop's end the sources run straight on.
    expect(playing.session.sources().filter((source) => source.startFrame === 2 * sampleRate).map((source) => source.sourceOffsetFrame)).toEqual([0])
    expect(playing.session.sources().some((source) => source.startFrame < 2 * sampleRate && source.stopFrame > 10 * sampleRate)).toBe(true)
    expect(playing.controller.isRecording()).toBe(true)
    expectPlaying(playing)
  } finally {
    warn.mockRestore()
    playing.controller.dispose()
  }
}, 30_000)

for (const project of [
  { name: 'clips read from pages', tracks: endingClips },
  { name: 'no clips', tracks: [audioTrack('empty', [])] },
  { name: 'more ended clips than the next window leaves room for', tracks: crowdedClips },
]) {
  test(`a recording started during a refresh opens its input at once and playback goes on, with ${project.name}`, async () => {
    const playing = await startPlayback({ tracks: project.tracks, audioContext: recordingContext })

    try {
      const refresh = await playing.playIntoRefresh(0, playing.holdNextCompile)
      await refresh.playOn(refresh.frame() + 2 * sampleRate)

      const recording = playing.controller.startRecording({
        appSessionId: 'take', stream: recordingStream, layout: 'mono', inputChannel: 0, gain: 1, polarity: 1, monitoring: false, punchStartFrame: 0,
      }).then(() => 'recording', (error: Error) => error.message)

      await Bun.sleep(0)
      const openedDuringRefresh = playing.session.inputsOpened()
      await refresh.finish()
      expect({ recording: await recording, openedDuringRefresh }).toEqual({ recording: 'recording', openedDuringRefresh: 1 })
      await refresh.playOn(refresh.frame() + 4 * sampleRate)
      expectPlaying(playing)
      expect(playing.controller.isRecording()).toBe(true)
    } finally { playing.controller.dispose() }
  }, 30_000)
}
