import { expect, test } from 'bun:test'
import { audioCoreContractVersion } from '@daw-browser/audio-core-contract'
import type { AudioAssetRef } from '@daw-browser/audio-core-contract'
import type { PreparedStretchArtifactRepository } from '@daw-browser/audio-engine/prepared-stretch-store'
import type { AudioPcmSourceDescriptor } from '@daw-browser/shared'
import { fitPagedWindow, preparePagedSources, requiredPagedPagePlan } from '~/lib/portable-paged-sources'
import type { PortableSession } from '~/lib/portable-paged-sources'
import type { PreparedPortableSource } from '@daw-browser/audio-engine/portable-session-compiler'
import { portableWasmPagedPageFrames as pageFrames } from '@daw-browser/audio-engine/portable-wasm-protocol'

const asset: AudioAssetRef = {
  version: audioCoreContractVersion,
  assetId: 'asset:1',
  frameCount: 1_000,
  sampleRateHz: 48_000,
  channelCount: 1,
}

const descriptor: AudioPcmSourceDescriptor = {
  identity: 'descriptor:1',
  durationSec: asset.frameCount / asset.sampleRateHz,
  frameCount: asset.frameCount,
  sampleRate: asset.sampleRateHz,
  channelCount: asset.channelCount,
  readPages: async function* () {},
}

const source = (sourceNodeId: string, sequence: number): PreparedPortableSource => ({
  version: audioCoreContractVersion,
  epoch: 1,
  sequence,
  sourceNodeId,
  sourceIdentity: sourceNodeId,
  assetId: asset.assetId,
  startFrame: 0,
  stopFrame: 100,
  sourceOffsetFrame: 0,
  sourceFrameCount: 100,
  gain: 1,
  fadeInStartFrame: 0,
  fadeInEndFrame: 0,
  fadeOutStartFrame: 100,
  fadeOutEndFrame: 100,
})

const disposed = () => new Error('Portable playback session was disposed.')
const unused = async () => { throw new Error('unused') }

const repository: PreparedStretchArtifactRepository = {
  find: async () => null,
  acquireLease: async () => { throw new Error('unused') },
  begin: unused,
  read: async function* () {},
  cleanupSession: unused,
}

// The second source's range fails after the first one is prepared, so the first preparation has to be released.
const sessionDisposedDuringRelease = (released: number[], failure: Error): PortableSession => {
  let ranges = 0

  return {
    connectInput: () => () => undefined,
    dispose: () => undefined,
    installSchedule: unused,
    markActive: () => undefined,
    onFault: () => () => false,
    onRecordingStatus: () => () => false,
    postRecordingControl: () => undefined,
    prepareGraph: unused,
    publishGraph: unused,
    registerAsset: unused,
    scheduleSources: unused,
    setTransport: unused,
    writeAssetPage: unused,
    prepareAssetRange: async () => {
      ranges += 1

      if (ranges === 3) throw failure

      return { status: 'prepared', preparationId: ranges }
    },
    releaseAssetPreparation: async (preparationId) => {
      released.push(preparationId)

      // The page-warming preparation (1) releases normally; the later ones race the session's disposal.
      if (preparationId === 1) return 'released'
      throw disposed()
    },
  }
}

test('a paged preparation failure is not replaced by a disposed session rejecting the cleanup release', async () => {
  const unhandled: unknown[] = []
  const onUnhandled: NodeJS.UnhandledRejectionListener = (reason) => { unhandled.push(reason) }
  const released: number[] = []
  const failure = new Error('range preparation failed')
  process.on('unhandledRejection', onUnhandled)

  try {
    const preparing = preparePagedSources({
      session: sessionDisposedDuringRelease(released, failure),
      sources: [source('source:1', 1), source('source:2', 2)],
      preparedStretchAssets: [],
      ordinaryDescriptors: new Map([[asset.assetId, { asset, descriptor }]]),
      repository,
      generation: 1,
      preparationCapacity: 8,
    })

    await expect(preparing).rejects.toBe(failure)
    await new Promise((resolve) => setImmediate(resolve))
    expect(released).toEqual([1, 2])
    expect(unhandled).toEqual([])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

// One asset of six pages, a session that holds the pages written to it, and the page runs the descriptor is asked for.
const sixPageAsset = (offsets: readonly number[]) => {
  const long: AudioAssetRef = { ...asset, frameCount: 6 * pageFrames }
  const reads: [number, number][] = []
  const writes: number[] = []

  const reader: AudioPcmSourceDescriptor = {
    ...descriptor,
    frameCount: long.frameCount,
    readPages: async function* ({ startFrame = 0, endFrame = long.frameCount } = {}) {
      reads.push([startFrame, endFrame])

      for (let frame = startFrame; frame < endFrame; frame += pageFrames) {
        const frameCount = Math.min(pageFrames, endFrame - frame)
        yield { startFrame: frame, frameCount, sampleRate: long.sampleRateHz, channelCount: 1, planes: [new Float32Array(frameCount)] }
      }
    },
  }

  const session: PortableSession = {
    ...sessionDisposedDuringRelease([], new Error('unused')),
    writeAssetPage: async (_assetId, _generation, pageIndex) => {
      writes.push(pageIndex)

      return { status: 'written' }
    },
    prepareAssetRange: async (_assetId, _generation, start, count) => {
      const missing = Array.from({ length: Math.ceil(count / pageFrames) + 1 }, (_, index) => Math.floor(start / pageFrames) + index)
        .find((page) => page * pageFrames < start + count && !writes.includes(page))

      return missing === undefined ? { status: 'prepared', preparationId: 1 } : { status: 'missing-page', firstMissingPage: missing }
    },
    releaseAssetPreparation: async () => 'released',
  }

  const prepare = () => preparePagedSources({
    session,
    sources: offsets.map((offset, index) => ({ ...source(`source:${index}`, index), sourceOffsetFrame: offset, sourceFrameCount: long.frameCount - offset })),
    preparedStretchAssets: [],
    ordinaryDescriptors: new Map([[long.assetId, { asset: long, descriptor: reader }]]),
    repository,
    generation: 1,
    preparationCapacity: 8,
  })

  return { reads, writes, prepare }
}

test('sources whose pages overlap decode the asset once, whatever order they list their offsets in', async () => {
  const { reads, writes, prepare } = sixPageAsset([3 * pageFrames + 10, pageFrames + 10, 0])
  await prepare()

  expect(reads).toEqual([[0, 6 * pageFrames]])
  expect(writes.toSorted()).toEqual([0, 1, 2, 3, 4, 5])
})

test('pages the sources do not need are not read', async () => {
  const { reads, prepare } = sixPageAsset([5 * pageFrames + 10])
  await prepare()

  // The resampler margin reaches back into page 4.
  expect(reads).toEqual([[4 * pageFrames, 6 * pageFrames]])
})

const prepared = async () => ({ events: [], preparations: [] })

// A refresh keeps the sources still playing up to its old end, so a window shrunk to end at or before that end would
// schedule the same frames twice once the next refresh continues from the shorter end: no size below it fits.
test('a window that would end at or before the minimum end is no extension', async () => {
  const attempts: number[] = []

  const fit = await fitPagedWindow({
    horizonSec: 4,
    pageSec: 1,
    minEndFrame: 10,
    compile: (horizonSec) => ({ sources: [], scheduleRange: { startFrame: 0, endFrame: 7 + horizonSec } }),
    prepare: async () => {
      attempts.push(attempts.length)

      if (attempts.length === 1) throw new Error('Portable paged playback requires 65 prepared ranges')

      return prepared()
    },
  })

  expect(fit).toBe('no-extension')
  expect(attempts).toEqual([0])
})

// The engine takes one table of the held and the new sources, so the new ones may fill only what the held leave.
test('a window shrinks until its new sources fit beside the held ones', async () => {
  const fit = await fitPagedWindow({
    horizonSec: 4,
    pageSec: 1,
    maxSources: 25,
    compile: (horizonSec) => ({ sources: Array.from({ length: horizonSec * 10 }, (_, index) => source(`s${index}`, index + 1)), scheduleRange: { startFrame: 0, endFrame: 100 + horizonSec } }),
    prepare: prepared,
  })

  expect(fit === 'refused' || fit === 'no-fit' || fit === 'no-extension' ? fit : fit.sources.length).toBe(20)
})

// A refresh costs two windows (own and doubled) per candidate horizon, so planning must not scale with the pages a source spans:
// 30 s of 30 tracks is thousands of pages, and the plan runs on the main thread.
test('a page plan counts the pages of overlapping sources without visiting each page', () => {
  const huge: AudioAssetRef = { ...asset, frameCount: 1_000_000 * pageFrames }
  const other: AudioAssetRef = { ...asset, assetId: 'asset:2', frameCount: 10 * pageFrames }

  const from = (offsetPages: number, pages: number, assetId: string): PreparedPortableSource => ({
    ...source(`${assetId}:${offsetPages}`, offsetPages),
    assetId,
    sourceOffsetFrame: offsetPages * pageFrames + 1,
    sourceFrameCount: pages * pageFrames - 2,
  })

  const startedAt = performance.now()

  const plan = requiredPagedPagePlan(
    [from(0, 900_000, huge.assetId), from(400_000, 600_000, huge.assetId), from(2, 3, other.assetId), from(4, 2, other.assetId)],
    [],
    new Map([huge, other].map((entry) => [entry.assetId, { asset: entry, descriptor: { ...descriptor, frameCount: entry.frameCount } }])),
  )

  const elapsedMs = performance.now() - startedAt
  // The resampler margin reaches one page past each side: [0, 1_000_000) on the huge asset, [1, 7) on the other.
  expect(plan?.pageCount).toBe(1_000_000 + 6)
  expect(plan?.preparationCount).toBe(4)
  expect(elapsedMs).toBeLessThan(50)
})
