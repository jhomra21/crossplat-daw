import 'fake-indexeddb/auto'
import { expect, test } from 'bun:test'
import { audioCoreContractVersion } from '@daw-browser/audio-core-contract'
import { audioCoreWasmAbiVersion, audioCoreWasmArtifactVersion, audioCoreWasmPagedAbiVersion } from '@daw-browser/audio-core-wasm'
import { assertPortableFrameSchedule, type PortableFrameSchedule } from '@daw-browser/audio-engine/portable-frame-scheduling'
import { resolveLiveMixerGraph } from '@daw-browser/audio-engine/live-mixer-runtime'
import {
  portableWasmPagedMaxChannels,
  portableWasmPagedPageFrames,
  portableWasmPagedSlotCount,
  type PortableWasmPreparedSourceEvent,
  type PortableWasmStatusMessage,
} from '@daw-browser/audio-engine/portable-wasm-protocol'
import { portableWasmPagedPreparationCount, type PortableWasmBackendSelection } from '@daw-browser/audio-engine/wasm-audio-worklet-backend'
import type { LivePlaybackTransport } from '~/lib/live-playback-snapshot'
import { createPortableBrowserPlaybackController } from '~/lib/portable-browser-playback-controller'
import type { RuntimeTrack } from '~/lib/timeline-runtime-types'

// The worklet's page table, as native/audio-core/src/audio_core_assets.cpp keeps it: a preparation pins every page of its
// source range until it is released, a write evicts an unpinned page when the table is full and fails when all are pinned,
// and a preparation is released only once its sources have stopped.
const sampleRate = 48_000
const sourceFrames = 90 * sampleRate
const clipCount = 30

const createPinningSession = () => {
  const pages = new Map<string, number>()
  const preparations = new Map<number, { keys: string[]; stopFrame: number }>()
  const scheduledStops: number[] = []
  const writeFailures: string[] = []
  let publishFailures = 0
  let nextPreparationId = 1
  let positionFrame = 0
  let epoch = 1

  // The map is in least recently used order, as the table's access sequence is.
  const touch = (key: string, pinned: number) => {
    const pins = pages.get(key) ?? 0

    pages.delete(key)
    pages.set(key, pins + pinned)
  }

  let transportPosition: ((message: Extract<PortableWasmStatusMessage, { type: 'transport-position' }>) => void) | undefined

  return {
    scheduledStops,
    writeFailures,
    failNextPublish: () => { publishFailures += 1 },
    pagedCapabilities: {
      pagedAbi: audioCoreWasmPagedAbiVersion,
      pageFrames: portableWasmPagedPageFrames,
      slotCount: portableWasmPagedSlotCount,
      maxChannels: portableWasmPagedMaxChannels,
      preparationCount: portableWasmPagedPreparationCount,
    },
    residentPageCount: () => pages.size,
    connectInput: () => () => undefined,
    dispose: () => undefined,
    markActive: () => undefined,
    onFault: () => () => true,
    onRecordingStatus: () => () => true,
    onTransportPosition: (listener: typeof transportPosition) => {
      transportPosition = listener

      return () => true
    },
    postRecordingControl: () => undefined,
    prepareGraph: async () => undefined,
    publishGraph: async () => {
      if (publishFailures === 0) return
      publishFailures -= 1
      throw new Error('publish refused')
    },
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
      const first = Math.floor(sourceOffsetFrame / portableWasmPagedPageFrames)
      const last = Math.floor((sourceOffsetFrame + sourceFrameCount - 1) / portableWasmPagedPageFrames)
      const keys = Array.from({ length: last - first + 1 }, (_, index) => `${assetId}:${first + index}`)
      const missing = keys.findIndex((key) => !pages.has(key))

      if (missing !== -1) return { status: 'missing-page' as const, firstMissingPage: first + missing }

      if (preparations.size >= portableWasmPagedPreparationCount) return { status: 'capacity-exceeded' as const, firstMissingPage: undefined }

      for (const key of keys) touch(key, 1)
      const id = nextPreparationId
      nextPreparationId += 1
      preparations.set(id, { keys, stopFrame: 0 })

      return { status: 'prepared' as const, preparationId: id }
    },
    schedulePreparedSources: async (_revision: number, _epoch: number, events: readonly PortableWasmPreparedSourceEvent[]) => {
      for (const event of events) {
        const preparation = preparations.get(event.preparationId)

        if (preparation) preparation.stopFrame = Math.max(preparation.stopFrame, event.stopFrame)
        scheduledStops.push(event.stopFrame)
      }
    },
    releaseAssetPreparation: async (preparationId: number) => {
      const preparation = preparations.get(preparationId)

      if (!preparation) return 'stale-preparation' as const

      if (preparation.stopFrame > positionFrame) return 'asset-in-use' as const

      for (const key of preparation.keys) pages.set(key, (pages.get(key) ?? 1) - 1)
      preparations.delete(preparationId)

      return 'released' as const
    },
    // A new epoch clears the core's sources, so every preparation has ended.
    setTransport: async (nextEpoch: number) => {
      if (nextEpoch === epoch) return
      epoch = nextEpoch

      for (const preparation of preparations.values()) preparation.stopFrame = 0
    },
    emitPosition: (frame: number, sequence: number) => {
      positionFrame = frame
      transportPosition?.({ version: 2, type: 'transport-position', sessionId: 1, epoch, sequence, running: true, frame })
    },
  }
}

const descriptor = (assetId: string, readPageStarts: number[]) => ({
  identity: `descriptor:${assetId}`,
  durationSec: sourceFrames / sampleRate,
  frameCount: sourceFrames,
  sampleRate,
  channelCount: 1,
  readPages: async function* (options: { startFrame?: number; endFrame?: number } = {}) {
    const startFrame = options.startFrame ?? 0
    const endFrame = options.endFrame ?? sourceFrames

    for (let frame = startFrame; frame < endFrame; frame += portableWasmPagedPageFrames) {
      const frameCount = Math.min(portableWasmPagedPageFrames, endFrame - frame)
      readPageStarts.push(frame)
      yield { startFrame: frame, frameCount, sampleRate, channelCount: 1, planes: [new Float32Array(frameCount)] }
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
const thirtyTrackCompilation = (transport: LivePlaybackTransport, fileCount = 1, bpm = 120) => {
  const fileIds = Array.from({ length: fileCount }, (_, index) => `shared-file-${index}`)

  const tracks: RuntimeTrack[] = Array.from({ length: clipCount }, (_, index) => ({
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
      assets: fileIds.map((assetId) => ({ assetId, source: { durationSec: 90, sampleRate, channelCount: 1 } })),
      mixer: {
        graph: resolveLiveMixerGraph(tracks, {}),
        fx: { masterFxInstances: [], trackFx: {} },
        automationEnvelopes: [],
        sidechainRoutes: [],
      },
    },
  }
}

const startTransport: LivePlaybackTransport = { state: 'playing', playheadSec: 0, loopEnabled: false, loopStartSec: 0, loopEndSec: 0 }
const noLoop = { loopEnabled: false, loopStartSec: 0, loopEndSec: 0 }

const startPlayback = async (input: { fileCount?: number; transport?: LivePlaybackTransport } = {}) => {
  const session = createPinningSession()
  const faults: string[] = []
  let compiles = 0
  let bpm = 120

  const controller = createPortableBrowserPlaybackController({
    compileSnapshot: async (transport) => {
      compiles += 1

      return thirtyTrackCompilation(transport, input.fileCount, bpm)
    },
    fingerprintSnapshot: (snapshot) => String(snapshot.bpm),
    getAudioContext: () => context,
    scheduleHorizonSec: 30,
    resolveSource: async (clip) => descriptor(clip.sourceAssetKey ?? 'missing', []),
    backend: { createPlaybackSession: async () => session },
    select: async () => selected,
    reportFault: (message) => faults.push(message),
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
      tightest = Math.min(tightest, Math.max(...session.scheduledStops) - frame)
    }

    return tightest
  }

  const seek = async (sec: number) => {
    session.scheduledStops.length = 0
    await expect(controller.seek(sec, noLoop)).resolves.toBe('started')
    sequence = 0
  }

  return { session, faults, controller, play, seek, compiles: () => compiles, setBpm: (value: number) => { bpm = value } }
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
