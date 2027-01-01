import type { PortableWasmPlaybackSession } from "@daw-browser/audio-engine/wasm-audio-worklet-backend"
import { audioCoreResamplerMarginFrames, type AudioAssetRef } from "@daw-browser/audio-core-contract"
import type { PreparedPortableSession } from "@daw-browser/audio-engine/portable-session-compiler"
import { nextLoopBoundaryFrame, type LoopFrames } from "@daw-browser/audio-engine/loop-frame-schedule"
import { portableWasmPagedPageFrames, portableWasmPagedSlotCount, type PortableWasmPreparedSourceEvent } from "@daw-browser/audio-engine/portable-wasm-protocol"
import type { LivePlaybackSnapshot } from "~/lib/live-playback-snapshot"
import type { PreparedStretchArtifactRepository } from "@daw-browser/audio-engine/prepared-stretch-store"
import type { AudioPcmSourceDescriptor, DecodedAudioPage } from "@daw-browser/shared"
import { isPagedStretchAsset, planarPcm, preparedSession } from "~/lib/portable-playback-assets"
import type { PortablePreparedStretch, PortableOrdinaryDescriptor } from "~/lib/portable-playback-assets"

export type PortableSession = Pick<
  PortableWasmPlaybackSession,
  | "connectInput" | "dispose" | "installSchedule" | "markActive" | "onFault" | "onRecordingStatus" | "postRecordingControl" | "prepareGraph" | "publishGraph" | "registerAsset" | "scheduleSources" | "setTransport"
> & {
  setTempo?: PortableWasmPlaybackSession["setTempo"]
  releaseAsset?: PortableWasmPlaybackSession["releaseAsset"]
  pagedCapabilities?: PortableWasmPlaybackSession["pagedCapabilities"]
  registerPagedAsset?: PortableWasmPlaybackSession["registerPagedAsset"]
  writeAssetPage?: PortableWasmPlaybackSession["writeAssetPage"]
  pagePlanes?: PortableWasmPlaybackSession["pagePlanes"]
  prepareAssetRange?: PortableWasmPlaybackSession["prepareAssetRange"]
  schedulePreparedSources?: PortableWasmPlaybackSession["schedulePreparedSources"]
  replaceSources?: PortableWasmPlaybackSession["replaceSources"]
  resetSources?: PortableWasmPlaybackSession["resetSources"]
  releaseAssetPreparation?: PortableWasmPlaybackSession["releaseAssetPreparation"]
  trimAssetPages?: PortableWasmPlaybackSession["trimAssetPages"]
  queueProcessorEvents?: PortableWasmPlaybackSession["queueProcessorEvents"]
  queueInstrumentEvents?: PortableWasmPlaybackSession["queueInstrumentEvents"]
  reenableProcessorAutomation?: PortableWasmPlaybackSession["reenableProcessorAutomation"]
  onTransportPosition?: PortableWasmPlaybackSession["onTransportPosition"]
  selectDeviceTapNode?: PortableWasmPlaybackSession["selectDeviceTapNode"]
  onDeviceTap?: PortableWasmPlaybackSession["onDeviceTap"]
  onOutputMeters?: PortableWasmPlaybackSession["onOutputMeters"]
  selectSpectrum?: PortableWasmPlaybackSession["selectSpectrum"]
  onSpectrum?: PortableWasmPlaybackSession["onSpectrum"]
  onGraphContinuity?: PortableWasmPlaybackSession["onGraphContinuity"]
}

export type PortablePagedPreparation = {
  id: number
  assetId: string
  // The range it prepared: a source whose own range lies within it can play from it.
  sourceOffsetFrame: number
  coverageEnd: number
  pageKeys: readonly string[]
  stopFrame: number
  released: boolean
}

export type PortablePreparedSource = PortableWasmPreparedSourceEvent & {
  preparation: PortablePagedPreparation
}

const pagedSourceCoverage = (
  asset: {
    asset: AudioAssetRef
    pageFrames: number
    descriptor?: AudioPcmSourceDescriptor
    artifactId?: string
  },
  source: Extract<PreparedPortableSession, { supported: true }>["sources"][number],
) => {
  const sourceOffset = source.sourceOffsetFrame + (source.sourceOffsetFraction ?? 0)
  const lastPosition = sourceOffset + source.sourceFrameCount - 1
  // The kernel reads real asset frames on both sides of the region.
  const coverageStart = Math.max(0, source.sourceOffsetFrame - audioCoreResamplerMarginFrames)
  const requiredEnd = Math.min(asset.asset.frameCount, Math.floor(lastPosition) + 2 + audioCoreResamplerMarginFrames)
  // The frame count is rounded up from the start, so the end of a resampled source moves by up to a frame when it starts later.
  const coverageEnd = Math.min(asset.asset.frameCount, requiredEnd + 1)

  if (
    !Number.isFinite(sourceOffset)
    || !Number.isSafeInteger(source.sourceOffsetFrame)
    || source.sourceOffsetFrame < 0
    || !Number.isSafeInteger(source.sourceFrameCount)
    || source.sourceFrameCount < 1
    || source.sourceOffsetFrame >= asset.asset.frameCount
    || source.sourceFrameCount > asset.asset.frameCount - source.sourceOffsetFrame
    || coverageEnd <= source.sourceOffsetFrame
  ) return undefined
  const firstPage = Math.floor(coverageStart / asset.pageFrames)
  const lastPage = Math.floor((coverageEnd - 1) / asset.pageFrames)


  return { firstPage, lastPage, coverageStart, requiredEnd, coverageEnd }
}

const pageKeysOfRun = (assetId: string, run: readonly [number, number]) =>
  Array.from({ length: run[1] - run[0] + 1 }, (_, index) => `${assetId}:${run[0] + index}`)

// Pages are counted as merged runs per asset: the plan runs on the main thread for every window a refresh costs, and a
// window spans thousands of pages, so it must not visit each one. `pageKeys` is for the callers that compare against
// held preparations.
const mergedRunLength = (runs: [number, number][]) => {
  let length = 0
  let end = -1

  for (const [first, last] of runs.toSorted((left, right) => left[0] - right[0])) {
    length += Math.max(0, last - Math.max(first, end + 1) + 1)
    end = Math.max(end, last)
  }

  return length
}

export const requiredPagedPagePlan = (
  sources: readonly Extract<PreparedPortableSession, { supported: true }>["sources"][number][],
  preparedStretchAssets: readonly PortablePreparedStretch[],
  ordinaryDescriptors: ReadonlyMap<string, PortableOrdinaryDescriptor>,
) => {
  const pagedAssets = new Map<string, {
    asset: AudioAssetRef
    pageFrames: number
    descriptor?: AudioPcmSourceDescriptor
    artifactId?: string
  }>([
    ...[...ordinaryDescriptors.values()].map((entry) => [entry.asset.assetId, {
      asset: entry.asset,
      pageFrames: portableWasmPagedPageFrames,
      descriptor: entry.descriptor,
    }] as const),
    ...preparedStretchAssets.flatMap((asset) => isPagedStretchAsset(asset) ? [[asset.asset.assetId, {
      asset: asset.asset,
      pageFrames: asset.manifest.pageFrames,
      artifactId: asset.artifactId,
    }] as const] : []),
  ])

  const runsByAsset = new Map<string, [number, number][]>()
  let preparationCount = 0

  for (const source of sources) {
    const asset = pagedAssets.get(source.assetId)

    if (!asset) continue
    const coverage = pagedSourceCoverage(asset, source)

    if (!coverage) return undefined
    preparationCount += 1

    runsByAsset.set(source.assetId, [...runsByAsset.get(source.assetId) ?? [], [coverage.firstPage, coverage.lastPage]])
  }

  return {
    pageCount: [...runsByAsset.values()].reduce((count, runs) => count + mergedRunLength(runs), 0),
    pageKeys: () => new Set([...runsByAsset].flatMap(([assetId, runs]) => runs.flatMap((run) => pageKeysOfRun(assetId, run)))),
    preparationCount,
  }
}

type PagePlan = NonNullable<ReturnType<typeof requiredPagedPagePlan>>

type PreparedSource = Extract<PreparedPortableSession, { supported: true }>["sources"][number]

// A window leaves room for the next one when the pages of both together (a window twice as long, since its own sources keep
// their pages until they stop) fit the page table, and its preparations beside those of the sources that go on past its end
// fit the preparation table. Where a plan cannot be made, nothing is known against the window.
const leavesRoomForNextWindow = (
  plan: (sources: readonly PreparedSource[]) => PagePlan | undefined,
  own: { sources: readonly PreparedSource[]; endFrame: number },
  doubledSources: readonly PreparedSource[],
  capacity: { pageCount: number; preparationCount: number },
) => {
  const ownPlan = plan(own.sources)
  const doubledPlan = plan(doubledSources)
  const continuationPlan = plan(doubledSources.filter((source) => source.stopFrame > own.endFrame))

  return !ownPlan || !doubledPlan || !continuationPlan || (
    doubledPlan.pageCount <= capacity.pageCount
    && ownPlan.preparationCount + continuationPlan.preparationCount <= capacity.preparationCount
  )
}

// What fitPagedWindow costs a window against: the session's page slots and its preparation table.
export const pagedWindowRoom = (input: {
  session: PortableSession
  preparedStretchAssets: readonly PortablePreparedStretch[]
  ordinaryDescriptors: ReadonlyMap<string, PortableOrdinaryDescriptor>
  preparationCapacity: number
}) => ({
  plan: (sources: readonly Extract<PreparedPortableSession, { supported: true }>["sources"][number][]) =>
    requiredPagedPagePlan(sources, input.preparedStretchAssets, input.ordinaryDescriptors),
  capacity: {
    pageCount: input.session.pagedCapabilities?.slotCount ?? portableWasmPagedSlotCount,
    preparationCount: input.preparationCapacity,
  },
})

export const pagedCapacityError = (input: {
  pageCount: number
  pageCapacity: number
  preparationCount: number
  preparationCapacity: number
  baselinePreparationCount?: number
}) => {
  if (input.pageCount > input.pageCapacity) {
    return new Error(
      `Portable paged playback requires ${input.pageCount} resident pages, `
        + `but only ${input.pageCapacity} are available.`,
    )
  }

  const totalPreparations = input.preparationCount + (input.baselinePreparationCount ?? 0)

  if (totalPreparations > input.preparationCapacity) {
    if (input.baselinePreparationCount === undefined) {
      return new Error(
        `Portable paged playback requires ${input.preparationCount} prepared ranges, `
          + `but only ${input.preparationCapacity} are available.`,
      )
    }

    return new Error(
      `Portable paged playback refresh requires ${totalPreparations} prepared ranges `
        + `(${input.baselinePreparationCount ?? 0} active baseline + ${input.preparationCount} continuation), `
        + `but only ${input.preparationCapacity} are available.`,
    )
  }

  return undefined
}

export const fitPortableStartupHorizon = (input: {
  snapshot: LivePlaybackSnapshot
  sampleRateHz: number
  epoch: number
  projectGeneration: number
  requestedHorizonSec: number
  sourceFirstSequence: number
  preparedStretchAssets: readonly PortablePreparedStretch[]
  ordinaryDescriptors: ReadonlyMap<string, PortableOrdinaryDescriptor>
  pageSlotCapacity: number
  preparationCapacity: number
  signal?: AbortSignal
}) => {
  const pageFrames = portableWasmPagedPageFrames
  const requestedFrames = Math.round(input.requestedHorizonSec * input.sampleRateHz)

  const compileAt = (horizonFrames: number) => preparedSession(
    input.snapshot,
    input.sampleRateHz,
    input.epoch,
    input.projectGeneration,
    horizonFrames / input.sampleRateHz,
    input.sourceFirstSequence,
    input.preparedStretchAssets,
    undefined,
    input.ordinaryDescriptors,
  )

  const capacity = { pageCount: input.pageSlotCapacity, preparationCount: input.preparationCapacity }

  const planOf = (sources: readonly PreparedSource[]) =>
    requiredPagedPagePlan(sources, input.preparedStretchAssets, input.ordinaryDescriptors)

  const doubledSourcesOf = (horizonFrames: number) => {
    const doubled = compileAt(horizonFrames * 2)

    return doubled.supported ? doubled.sources : []
  }

  // The longest window that leaves room for the next one comes first: a window that fills the page table would hold every
  // page until its sources stop, and the extension that has to land before then would have none free. A window short of
  // that is the fallback, as is a window the event limit cut below a page: it only holds fewer sources.
  for (const reserveRoom of [true, false]) {
    for (
      let horizonFrames = requestedFrames;
      horizonFrames >= pageFrames || horizonFrames === requestedFrames;
      horizonFrames -= pageFrames
    ) {
      input.signal?.throwIfAborted()
      const prepared = compileAt(horizonFrames)

      if (!prepared.supported) continue

      const plan = requiredPagedPagePlan(
        prepared.sources,
        input.preparedStretchAssets,
        input.ordinaryDescriptors,
      )

      if (!plan) throw new Error("Portable paged source range is outside its prepared asset.")

      if (
        plan.pageCount <= input.pageSlotCapacity
        && plan.preparationCount <= input.preparationCapacity
        && (!reserveRoom || leavesRoomForNextWindow(planOf, { sources: prepared.sources, endFrame: prepared.scheduleRange.endFrame }, doubledSourcesOf(horizonFrames), capacity))
      ) return prepared
    }
  }

  const minimumPrepared = preparedSession(
    input.snapshot,
    input.sampleRateHz,
    input.epoch,
    input.projectGeneration,
    pageFrames / input.sampleRateHz,
    input.sourceFirstSequence,
    input.preparedStretchAssets,
    undefined,
    input.ordinaryDescriptors,
  )

  if (!minimumPrepared.supported) throw new Error("Portable paged playback minimum horizon is unsupported.")

  const minimumPlan = requiredPagedPagePlan(
    minimumPrepared.sources,
    input.preparedStretchAssets,
    input.ordinaryDescriptors,
  )

  if (!minimumPlan) throw new Error("Portable paged source range is outside its prepared asset.")

  const capacityError = pagedCapacityError({
    pageCount: minimumPlan.pageCount,
    pageCapacity: input.pageSlotCapacity,
    preparationCount: minimumPlan.preparationCount,
    preparationCapacity: input.preparationCapacity,
  })

  if (capacityError) throw capacityError
  throw new Error(
    `Portable paged playback requires ${minimumPlan.preparationCount} prepared ranges, `
      + `but only ${input.preparationCapacity} are available.`,
  )
}

const readPortableWasmPages = async function* (input: {
  descriptor: AudioPcmSourceDescriptor
  startFrame: number
  endFrame: number
  takePlane?: () => Float32Array<ArrayBuffer>
  signal?: AbortSignal
}): AsyncGenerator<DecodedAudioPage> {
  const pageFrames = portableWasmPagedPageFrames
  const { descriptor, startFrame, endFrame, takePlane, signal } = input
  let expectedStartFrame = startFrame
  let accumulatedFrames = 0
  let accumulatedPlanes: Float32Array[] | undefined

  for await (const page of descriptor.readPages({ startFrame, endFrame, signal, keepOpen: true, takePlane })) {
    signal?.throwIfAborted()

    if (
      !Number.isSafeInteger(page.startFrame)
      || !Number.isSafeInteger(page.frameCount)
      || page.startFrame !== expectedStartFrame
      || page.frameCount <= 0
      || page.startFrame + page.frameCount > endFrame
      || page.sampleRate !== descriptor.sampleRate
      || page.channelCount !== descriptor.channelCount
      || page.planes.length !== descriptor.channelCount
      || page.planes.some((plane) => plane.length !== page.frameCount)
    ) {
      throw new Error("Portable ordinary source page metadata or coverage is invalid.")
    }

    if (accumulatedFrames === 0 && page.frameCount === Math.min(pageFrames, endFrame - page.startFrame)) {
      expectedStartFrame += page.frameCount
      yield page
      continue
    }

    let pageOffset = 0

    while (pageOffset < page.frameCount) {
      signal?.throwIfAborted()

      // Allocated per output page: the consumer transfers a yielded page's buffers, so a source page that spans two output pages must not keep writing into the first.
      const planes = accumulatedPlanes ?? Array.from(
        { length: descriptor.channelCount },
        () => new Float32Array(pageFrames),
      )

      accumulatedPlanes = planes
      const copyFrames = Math.min(page.frameCount - pageOffset, pageFrames - accumulatedFrames)

      for (let channel = 0; channel < descriptor.channelCount; channel += 1) {
        const sourcePlane = page.planes[channel]
        const destinationPlane = planes[channel]

        if (!sourcePlane || !destinationPlane) {
          throw new Error("Portable ordinary source page channel metadata is invalid.")
        }

        destinationPlane.set(
          sourcePlane.subarray(pageOffset, pageOffset + copyFrames),
          accumulatedFrames,
        )
      }

      pageOffset += copyFrames
      accumulatedFrames += copyFrames
      expectedStartFrame += copyFrames

      if (accumulatedFrames === pageFrames) {
        yield {
          startFrame: expectedStartFrame - pageFrames,
          frameCount: pageFrames,
          sampleRate: descriptor.sampleRate,
          channelCount: descriptor.channelCount,
          planes,
        }
        accumulatedPlanes = undefined
        accumulatedFrames = 0
      }
    }
  }

  signal?.throwIfAborted()

  if (expectedStartFrame !== endFrame) {
    throw new Error("Portable ordinary source pages do not cover the requested range exactly.")
  }

  if (accumulatedFrames > 0) {
    if (!accumulatedPlanes) throw new Error("Portable ordinary source page accumulator is missing.")
    yield {
      startFrame: endFrame - accumulatedFrames,
      frameCount: accumulatedFrames,
      sampleRate: descriptor.sampleRate,
      channelCount: descriptor.channelCount,
      planes: accumulatedPlanes.map((plane) => plane.slice(0, accumulatedFrames)),
    }
  }
}

// Registers an asset of a prepared graph with the worklet, from pages when a descriptor or a Stretch artifact serves it
// and from its decoded buffer otherwise.
export const registerGraphAsset = async (
  session: PortableSession,
  asset: AudioAssetRef,
  snapshot: LivePlaybackSnapshot,
  preparedStretchAssets: readonly PortablePreparedStretch[],
  ordinaryDescriptors: ReadonlyMap<string, PortableOrdinaryDescriptor>,
  generation: number,
) => {
  const source = snapshot.assets.find((candidate) => candidate.assetId === asset.assetId)
  const preparedSource = preparedStretchAssets.find((candidate) => candidate.asset.assetId === asset.assetId)

  if ((preparedSource && isPagedStretchAsset(preparedSource)) || ordinaryDescriptors.has(asset.assetId)) {
    if (preparedSource && isPagedStretchAsset(preparedSource) && preparedSource.manifest.pageFrames !== portableWasmPagedPageFrames) {
      throw new Error(`Portable Stretch artifact "${preparedSource.artifactId}" has an incompatible page size.`)
    }

    if (!session.registerPagedAsset) throw new Error("Portable playback backend does not expose paged asset support.")
    const registration = await session.registerPagedAsset(asset, generation)

    if (registration.status !== "registered") {
      throw new Error(`Portable paged audio asset "${asset.assetId}" was rejected (${registration.status}).`)
    }

    return
  }

  const pcm = preparedSource?.pcm ?? (source?.buffer ? planarPcm(source.buffer) : undefined)

  if (!pcm) throw new Error(`Portable playback asset "${asset.assetId}" is not hydrated.`)
  const result = await session.registerAsset(asset, pcm, generation)

  if (result.status !== "registered") throw new Error(`Portable audio asset "${asset.assetId}" was rejected.`)
}

export const releasePreparations = async (session: PortableSession, preparations: readonly PortablePagedPreparation[], generation: number) => {
  await Promise.all(preparations.map(async (preparation) => {
    if (preparation.released) return
    const result = await Promise.resolve(session.releaseAssetPreparation?.(preparation.id, generation)).catch(() => undefined)

    if (result === "released") preparation.released = true
  }))
}

export const preparePagedSources = async (input: {
  session: PortableSession
  sources: readonly Extract<PreparedPortableSession, { supported: true }>["sources"][number][]
  preparedStretchAssets: readonly PortablePreparedStretch[]
  ordinaryDescriptors: ReadonlyMap<string, PortableOrdinaryDescriptor>
  repository: PreparedStretchArtifactRepository
  generation: number
  preparationCapacity: number
  baselinePreparationCount?: number
  pinnedPageKeys?: ReadonlySet<string>
  // Preparations of an earlier attempt: a source whose range one of them holds plays from it. The ones left over are released
  // before anything is prepared, since the session has no room for both. The pages of those ranges are resident already.
  reusable?: readonly PortablePagedPreparation[]
  signal?: AbortSignal
}): Promise<{
  events: readonly PortableWasmPreparedSourceEvent[]
  preparations: readonly PortablePagedPreparation[]
}> => {
  const pagedAssets = new Map<string, {
    asset: AudioAssetRef
    pageFrames: number
    descriptor?: AudioPcmSourceDescriptor
    artifactId?: string
  }>([
    ...[...input.ordinaryDescriptors.values()].map((entry) => [entry.asset.assetId, {
      asset: entry.asset,
      pageFrames: portableWasmPagedPageFrames,
      descriptor: entry.descriptor,
    }] as const),
    ...input.preparedStretchAssets.filter(isPagedStretchAsset).map((asset) => [asset.asset.assetId, {
      asset: asset.asset,
      pageFrames: asset.manifest.pageFrames,
      artifactId: asset.artifactId,
    }] as const),
  ])

  if (pagedAssets.size === 0) return { events: [], preparations: [] }

  if (!input.session.prepareAssetRange || !input.session.writeAssetPage || !input.session.releaseAssetPreparation) {
    throw new Error("Portable playback backend does not expose paged asset support.")
  }

  const requiredPages = new Map<string, Set<number>>()
  const pagePlan = requiredPagedPagePlan(input.sources, input.preparedStretchAssets, input.ordinaryDescriptors)

  if (!pagePlan) throw new Error("Portable Stretch source range is outside its prepared asset.")
  const pinnedPageKeys = input.pinnedPageKeys ?? new Set<string>()
  const unionPageCount = new Set([...pinnedPageKeys, ...pagePlan.pageKeys()]).size

  const capacityError = pagedCapacityError({
    pageCount: unionPageCount,
    pageCapacity: input.session.pagedCapabilities?.slotCount ?? portableWasmPagedSlotCount,
    preparationCount: pagePlan.preparationCount,
    preparationCapacity: input.preparationCapacity,
    baselinePreparationCount: input.baselinePreparationCount,
  })

  if (capacityError) throw capacityError
  const spare = new Map<string, PortablePagedPreparation[]>()

  for (const preparation of input.reusable ?? []) {
    if (preparation.released) continue
    spare.set(preparation.assetId, [...spare.get(preparation.assetId) ?? [], preparation])
  }

  const reused = new Map<typeof input.sources[number], PortablePagedPreparation>()

  for (const source of input.sources) {
    const asset = pagedAssets.get(source.assetId)

    if (!asset) continue
    const coverage = pagedSourceCoverage(asset, source)

    if (!coverage) throw new Error(`Portable Stretch source range for "${source.sourceIdentity}" is invalid.`)
    const spares = spare.get(source.assetId) ?? []

    // A source that starts later than its range was prepared for plays from the rest of it. The shortest range that holds it
    // leaves the longer ones to the sources that need them.
    const held = spares
      .filter((preparation) => preparation.sourceOffsetFrame <= source.sourceOffsetFrame && preparation.coverageEnd >= coverage.requiredEnd)
      .reduce<PortablePagedPreparation | undefined>((shortest, preparation) => shortest
        && shortest.coverageEnd - shortest.sourceOffsetFrame <= preparation.coverageEnd - preparation.sourceOffsetFrame ? shortest : preparation, undefined)

    if (held) {
      spares.splice(spares.indexOf(held), 1)
      reused.set(source, held)
      continue
    }

    const pages = requiredPages.get(source.assetId) ?? new Set<number>()

    for (let page = coverage.firstPage; page <= coverage.lastPage; page += 1) pages.add(page)
    requiredPages.set(source.assetId, pages)
  }

  const availableSlots = input.session.pagedCapabilities?.slotCount ?? portableWasmPagedSlotCount

  if (unionPageCount > availableSlots) {
    throw new Error(`Portable paged playback requires ${unionPageCount} resident pages, but only ${availableSlots} are available.`)
  }

  await releasePreparations(input.session, [...spare.values()].flat(), input.generation)
  const preparations: PortablePagedPreparation[] = []
  const created: PortablePagedPreparation[] = []

  try {
    input.signal?.throwIfAborted()

    for (const [assetId, requiredIndexes] of requiredPages) {
      const asset = pagedAssets.get(assetId)

      if (!asset) continue

      // One decoder reads a whole run of missing pages: opening one per page costs more memory and time than the pages do.
      // Lowest page first, so a run reaches every page the next ones need and none is read again.
      const written = new Set<number>()

      for (const pageIndex of [...requiredIndexes].sort((left, right) => left - right)) {
        input.signal?.throwIfAborted()

        if (written.has(pageIndex)) continue
        const pageStart = pageIndex * asset.pageFrames
        const pageEnd = Math.min(asset.asset.frameCount, pageStart + asset.pageFrames)

        if (pageEnd <= pageStart) throw new Error(`Portable Stretch page ${pageIndex} is outside its asset.`)

        const range = await input.session.prepareAssetRange(
          assetId,
          input.generation,
          pageStart,
          pageEnd - pageStart,
          0,
        )

        if (range.status === "prepared") {
          const release = await input.session.releaseAssetPreparation(range.preparationId, input.generation)

          if (release !== "released") throw new Error(`Portable Stretch page preparation could not be released (${release}).`)
          continue
        }

        if (range.status !== "missing-page" || range.firstMissingPage === undefined) {
          throw new Error(`Portable Stretch page range for "${assetId}" was rejected (${range.status}).`)
        }

        const firstFrame = range.firstMissingPage * asset.pageFrames
        let lastPage = range.firstMissingPage

        while (requiredIndexes.has(lastPage + 1)) lastPage += 1
        const endFrame = Math.min(asset.asset.frameCount, (lastPage + 1) * asset.pageFrames)

        const pages = asset.descriptor
          ? readPortableWasmPages({
            descriptor: asset.descriptor,
            startFrame: firstFrame,
            endFrame,
            takePlane: input.session.pagePlanes?.take,
            signal: input.signal,
          })
          : asset.artifactId
            ? input.repository.read(asset.artifactId, firstFrame, endFrame)
            : undefined

        if (!pages) throw new Error(`Portable asset "${assetId}" has no page source.`)

        for await (const page of pages) {
          input.signal?.throwIfAborted()
          const pageIndex = page.startFrame / asset.pageFrames

          if (
            !Number.isSafeInteger(pageIndex)
            || pageIndex < 0
            || page.startFrame !== pageIndex * asset.pageFrames
            || page.frameCount <= 0
            || page.frameCount > asset.pageFrames
            || page.startFrame + page.frameCount > asset.asset.frameCount
            || page.sampleRate !== asset.asset.sampleRateHz
            || page.channelCount !== asset.asset.channelCount
            || page.planes.length !== asset.asset.channelCount
            || page.planes.some((plane) => plane.length !== page.frameCount)
          ) throw new Error(`Portable asset "${assetId}" page metadata or coverage is invalid.`)
          const result = await input.session.writeAssetPage(assetId, input.generation, pageIndex, page.frameCount, page.planes)
          input.signal?.throwIfAborted()

          if (result.status !== "written") throw new Error(`Portable page ${pageIndex} was rejected (${result.status}).`)
          written.add(pageIndex)
        }
      }
    }

    const events: PortableWasmPreparedSourceEvent[] = []

    for (const source of input.sources) {
      input.signal?.throwIfAborted()
      const asset = pagedAssets.get(source.assetId)

      if (!asset) continue
      const held = reused.get(source)

      if (held) {
        events.push({ ...source, preparationId: held.id })
        preparations.push({ ...held, stopFrame: source.stopFrame })
        continue
      }

      const coverage = pagedSourceCoverage(asset, source)

      if (!coverage) throw new Error(`Portable Stretch source range for "${source.sourceIdentity}" is invalid.`)

      const range = await input.session.prepareAssetRange(
        source.assetId,
        input.generation,
        coverage.coverageStart,
        coverage.coverageEnd - coverage.coverageStart,
        0,
      )

      if (range.status !== "prepared") {
        throw new Error(`Portable Stretch source range for "${source.sourceIdentity}" was rejected (${range.status}).`)
      }

      events.push({
        ...source,
        preparationId: range.preparationId,
      })

      const preparation = {
        id: range.preparationId,
        assetId: source.assetId,
        sourceOffsetFrame: source.sourceOffsetFrame,
        coverageEnd: coverage.coverageEnd,
        pageKeys: pageKeysOfRun(source.assetId, [coverage.firstPage, coverage.lastPage]),
        stopFrame: source.stopFrame,
        released: false,
      }

      preparations.push(preparation)
      created.push(preparation)
      // Only now: an abort while the worklet answered must find the preparation it granted, or its pages stay pinned.
      input.signal?.throwIfAborted()
    }

    return { events, preparations }
  } catch (error) {
    await releasePreparations(input.session, created, input.generation)
    throw error
  }
}

export const withPreparations = (
  events: readonly PortableWasmPreparedSourceEvent[],
  preparations: readonly PortablePagedPreparation[],
): PortablePreparedSource[] => events.map((event) => ({
  ...event,
  preparation: preparations.find((preparation) => preparation.id === event.preparationId)
    ?? (() => { throw new Error(`Portable preparation ${event.preparationId} is missing.`) })(),
}))

// The sources the worklet plays from a registered asset; the rest play from pages.
export const ordinarySourcesOf = (
  sources: readonly Extract<PreparedPortableSession, { supported: true }>["sources"][number][],
  preparedStretchAssets: readonly PortablePreparedStretch[],
  ordinaryDescriptors: ReadonlyMap<string, PortableOrdinaryDescriptor>,
) => sources.filter((source) => (
  !preparedStretchAssets.some((candidate) => isPagedStretchAsset(candidate) && candidate.asset.assetId === source.assetId)
  && !ordinaryDescriptors.has(source.assetId)
))

// The boundaries a window ends on, from the frame it starts at (`originFrame` is where its seconds count from).
export const loopWindowBoundaries = (fromFrame: number, originFrame: number, loop: LoopFrames | undefined, sampleRate: number) => {
  const firstFrame = nextLoopBoundaryFrame(fromFrame, loop)

  return loop && firstFrame !== undefined
    ? { firstSec: (firstFrame - originFrame) / sampleRate, periodSec: loop.lengthFrames / sampleRate }
    : undefined
}

// Shrinks a window a page at a time until its paged sources fit the session's page and preparation capacity. `refused`
// is a window that does not compile; `no-fit` is one that fits at no size; `no-extension` is one that only fits ending at
// or before `minEndFrame`, or that lacks pages the playing sources pin: the session may fit again once
// they are free. A candidate the compile calls `too-large` holds more sources than the engine takes, so a shorter one is tried.
export const fitPagedWindow = async <Candidate extends { sources: readonly PreparedSource[]; scheduleRange: { endFrame: number } }>(input: {
  horizonSec: number
  pageSec: number
  compile: (horizonSec: number) => Candidate | "too-large" | undefined
  // A refresh keeps the sources it holds and prepares the rest.
  isNew?: (source: PreparedSource) => boolean
  // The most new sources the engine's source table takes beside the ones a refresh holds.
  maxSources?: number
  // A refresh keeps the sources it holds up to its old end: a window ending at or before it would list those frames again.
  minEndFrame?: number
  prepare: (sources: readonly PreparedSource[]) => ReturnType<typeof preparePagedSources>
  // Where the schedule changes slice (a loop's start, then its end every period), in seconds from the horizon's origin. A
  // window long enough to reach one ends on one, never inside a pass: a window that cuts a pass holds a source for both
  // sides of every clip, and with the window before it still playing those are more preparations than the session takes.
  boundaries?: { firstSec: number; periodSec: number }
  // How a window's sources and a window twice as long are costed against the session's tables. A window that leaves room
  // for the one after it is preferred; one that does not is the fallback.
  room?: {
    plan: (sources: readonly PreparedSource[]) => PagePlan | undefined
    capacity: { pageCount: number; preparationCount: number }
  }
}): Promise<{
  candidate: Candidate
  sources: readonly PreparedSource[]
  paged: Awaited<ReturnType<typeof preparePagedSources>>
} | "refused" | "no-fit" | "no-extension"> => {
  const { isNew, room, boundaries } = input

  const upToBoundary = (windowSec: number) => !boundaries || windowSec < boundaries.firstSec
    ? windowSec
    : boundaries.firstSec + Math.floor((windowSec - boundaries.firstSec) / boundaries.periodSec + 1e-9) * boundaries.periodSec

  let short = false

  for (const reserveRoom of room ? [true, false] : [false]) {
    let previousWindowSec: number | undefined

    for (let horizonSec = input.horizonSec; horizonSec >= input.pageSec || horizonSec === input.horizonSec; horizonSec -= input.pageSec) {
      const windowSec = upToBoundary(horizonSec)

      if (windowSec === previousWindowSec) continue
      previousWindowSec = windowSec
      const candidate = input.compile(windowSec)

      if (!candidate) return "refused"

      if (candidate === "too-large") continue

      if (input.minEndFrame !== undefined && candidate.scheduleRange.endFrame <= input.minEndFrame) return "no-extension"
      const sources = isNew ? candidate.sources.filter(isNew) : candidate.sources

      if (input.maxSources !== undefined && sources.length > input.maxSources) continue

      if (reserveRoom && room) {
        const doubled = input.compile(windowSec * 2)

        // A window twice as long that the engine cannot take whole says nothing about its pages.
        if (doubled && doubled !== "too-large" && !leavesRoomForNextWindow(
          room.plan,
          { sources, endFrame: candidate.scheduleRange.endFrame },
          isNew ? doubled.sources.filter(isNew) : doubled.sources,
          room.capacity,
        )) continue
      }

      try {
        return { candidate, sources, paged: await input.prepare(sources) }
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("requires ")) throw error
        short = true
      }
    }
  }

  return short ? "no-extension" : "no-fit"
}

const scheduleSourcesInGlobalOrder = async (input: {
  session: PortableSession
  revision: number
  epoch: number
  ordinary: readonly Extract<PreparedPortableSession, { supported: true }>["sources"][number][]
  prepared: readonly PortableWasmPreparedSourceEvent[]
}) => {
  const ordinaryBySequence = new Map(input.ordinary.map((source) => [source.sequence, source]))
  const preparedBySequence = new Map(input.prepared.map((source) => [source.sequence, source]))
  const sequences = [...new Set([...ordinaryBySequence.keys(), ...preparedBySequence.keys()])].sort((left, right) => left - right)

  if (sequences.length === 0) {
    await input.session.scheduleSources(input.revision, input.epoch, [])

    return
  }

  let index = 0

  while (index < sequences.length) {
    const firstSequence = sequences[index]

    if (firstSequence === undefined) break
    const isPrepared = preparedBySequence.has(firstSequence)

    if (isPrepared) {
      if (!input.session.schedulePreparedSources) {
        throw new Error("Portable playback backend does not expose paged asset support.")
      }

      const group: PortableWasmPreparedSourceEvent[] = []

      while (index < sequences.length) {
        const sequence = sequences[index]

        if (sequence === undefined || !preparedBySequence.has(sequence)) break
        const event = preparedBySequence.get(sequence)

        if (!event) throw new Error(`Portable source sequence ${sequence} is missing from its schedule group.`)
        group.push(event)
        index += 1
      }

      await input.session.schedulePreparedSources(
        input.revision,
        input.epoch,
        group,
      )
    } else {
      const group: Extract<PreparedPortableSession, { supported: true }>["sources"][number][] = []

      while (index < sequences.length) {
        const sequence = sequences[index]

        if (sequence === undefined || preparedBySequence.has(sequence)) break
        const event = ordinaryBySequence.get(sequence)

        if (!event) throw new Error(`Portable source sequence ${sequence} is missing from its schedule group.`)
        group.push(event)
        index += 1
      }

      await input.session.scheduleSources(
        input.revision,
        input.epoch,
        group,
      )
    }
  }
}

export const replaceSourcesAtomically = async (input: {
  session: PortableSession
  revision: number
  epoch: number
  ordinary: readonly Extract<PreparedPortableSession, { supported: true }>["sources"][number][]
  prepared: readonly PortableWasmPreparedSourceEvent[]
}) => {
  if (input.session.replaceSources) {
    await input.session.replaceSources(input.revision, input.epoch, input.ordinary, input.prepared)

    return
  }

  await scheduleSourcesInGlobalOrder(input)
}
