import { selectPortableWasmAudioWorkletBackend, WasmAudioWorkletBackend } from "@daw-browser/audio-engine/wasm-audio-worklet-backend"
import { LIVE_SCHEDULE_HORIZON_SEC } from "@daw-browser/audio-engine/audio-engine"
import {
  portableRenderBlockCapacity,
  portableWasmPagedMaxChannels,
  portableWasmPagedPageFrames,
  portableWasmPagedSlotCount,
} from "@daw-browser/audio-engine/portable-wasm-protocol"
import { effectiveLoopForStart } from "@daw-browser/audio-engine/loop-frame-schedule"
import { unplayableOf } from "@daw-browser/audio-engine/portable-clip-projector"
import type { LivePlaybackCompileContext, LivePlaybackTransport } from "~/lib/live-playback-snapshot"
import { fitScheduleWindow, isPagedStretchAsset, resolveOrdinaryDescriptors, preparedSession } from "~/lib/portable-playback-assets"
import type { PortablePreparedStretch } from "~/lib/portable-playback-assets"
import { hasStretchClips } from "~/lib/portable-snapshot-reconcile"
import {
  fitPortableStartupHorizon,
  registerGraphAsset,
  preparePagedSources,
  releasePreparations,
  withPreparations,
  ordinarySourcesOf,
  replaceSourcesAtomically,
} from "~/lib/portable-paged-sources"
import type { PortableSession, PortablePagedPreparation } from "~/lib/portable-paged-sources"
import { type PortableStartResult, type PortableSessionFault, initialPositionSegments, portablePagedPreparationCapacity, type PreparedRuntime, type PortableControllerContext, safeProjectGeneration, standAt } from "~/lib/portable-playback-state"
import type { SessionLifecycle } from "~/lib/portable-playback-session"
import type { PlaybackSeek } from "~/lib/portable-playback-seek"
import { isPlaybackCancellation, plainEngineFaultText } from "~/lib/engine-fault-text"
import { perfMark } from "~/lib/perf-marks"

const audioOutputNotReady = "Playback is unavailable: the browser audio output is not ready."

export const createPlaybackStart = ({ input, stretchRepository, playback, deviceTap, meters, spectrum, position: positionEvents }: PortableControllerContext, lifecycle: SessionLifecycle, seeking: PlaybackSeek, refreshSchedule: () => Promise<PortableStartResult>) => {
  const { watchContext, compileSnapshot, reportFault, reportUnavailable, prepareStretch, failRecording, clearActiveSessionState, releaseExpiredPreparations, releasePreparedStretchAssets, releaseSession, teardownSession, releaseRuntime } = lifecycle
  const { seek } = seeking

const backend = input.backend ?? new WasmAudioWorkletBackend()
const select = input.select ?? ((project) => selectPortableWasmAudioWorkletBackend(undefined, project))

const prepareRuntime = async (
    transport: LivePlaybackTransport,
    generation: number,
    projectGeneration: number,
    runTransport: boolean,
    nextEpoch: number,
    sourceFirstSequence: number,
    compileContext?: LivePlaybackCompileContext,
  ): Promise<PreparedRuntime | undefined> => {
    const context = input.getAudioContext()

    if (!context) return undefined
    const preparationAbortController = new AbortController()

    const cancelled = () => generation !== playback.lifecycleGeneration
      || projectGeneration !== (input.getProjectGeneration?.() ?? 0)
      || preparationAbortController.signal.aborted

    const requestedFrame = Math.round(transport.playheadSec * context.sampleRate)
    let session: PortableSession | undefined
    let unsubscribeSessionFault: (() => void) | undefined
    let preparedStretchAssets: readonly PortablePreparedStretch[] = []
    let runtimePreparations: readonly PortablePagedPreparation[] = []
    const sessionFault: PortableSessionFault = {}
    let transferredStretchOwnership = false
    playback.startupAbortController = preparationAbortController

    try {
      const inputs = input.compileInputs?.()
      const compilation = await compileSnapshot(transport, compileContext)

      if (cancelled()) return undefined

      if (!compilation.supported) {
        reportUnavailable(compilation.reasons, runTransport)

        return undefined
      }

      if (hasStretchClips(compilation.snapshot)) {
        const preparation = await prepareStretch(compilation.snapshot, projectGeneration, preparationAbortController.signal)

        // Only a superseded start is unsupported: a Stretch clip that cannot be prepared plays as Re-Pitch.
        if (!preparation.supported) return undefined

        preparedStretchAssets = preparation.assets
      }

      if (cancelled()) return undefined

      const { descriptors: ordinaryDescriptors, unplayable: descriptorUnplayable } = await resolveOrdinaryDescriptors(
        compilation.snapshot,
        input.resolveSource,
        preparationAbortController.signal,
        undefined,
        preparedStretchAssets,
      )

      if (cancelled()) return undefined

      const { prepared, horizonSec: fittedHorizonSec } = fitScheduleWindow(input.scheduleHorizonSec ?? LIVE_SCHEDULE_HORIZON_SEC, (horizonSec) => preparedSession(
        compilation.snapshot,
        context.sampleRate,
        nextEpoch,
        safeProjectGeneration(projectGeneration),
        horizonSec,
        sourceFirstSequence,
        preparedStretchAssets,
        undefined,
        ordinaryDescriptors,
      ))

      if (!prepared.supported) {
        reportUnavailable(prepared.reasons, runTransport)

        return undefined
      }

      input.reportUnplayable?.(unplayableOf(compilation.snapshot.unplayable, descriptorUnplayable, prepared.unplayable))

      const selection = await select(prepared.qualification)

      if (cancelled()) return undefined

      if (!selection.selected) {
        reportUnavailable([selection.reason], runTransport)

        return undefined
      }

      const playbackSession = await backend.createPlaybackSession(context, selection.capability, portableRenderBlockCapacity(context))
      session = playbackSession
      unsubscribeSessionFault = playbackSession.onFault((error: Error) => {
        if (playback.active !== playbackSession) {
          sessionFault.error = error

          return
        }

        const recordingSession = playback.recording

        if (recordingSession) failRecording(recordingSession, error)
        input.reportFault?.(error.message)
        playback.unsubscribeFault = undefined
        clearActiveSessionState()
      })
      const hasPagedAssets = preparedStretchAssets.some(isPagedStretchAsset) || ordinaryDescriptors.size > 0

      const startupPrepared = hasPagedAssets
        ? fitPortableStartupHorizon({
          snapshot: compilation.snapshot,
          sampleRateHz: context.sampleRate,
          epoch: nextEpoch,
          projectGeneration: safeProjectGeneration(projectGeneration),
          requestedHorizonSec: fittedHorizonSec,
          sourceFirstSequence,
          preparedStretchAssets,
          ordinaryDescriptors,
          pageSlotCapacity: playbackSession.pagedCapabilities?.slotCount ?? portableWasmPagedSlotCount,
          preparationCapacity: playbackSession.pagedCapabilities?.preparationCount ?? portablePagedPreparationCapacity,
          signal: preparationAbortController.signal,
        })
        : prepared

      await playbackSession.prepareGraph(startupPrepared.graph)

      if (cancelled()) throw new Error("Portable browser playback startup was cancelled.")

      if (hasPagedAssets && (
        !playbackSession.registerPagedAsset
        || !playbackSession.writeAssetPage
        || !playbackSession.prepareAssetRange
        || !playbackSession.schedulePreparedSources
        || playbackSession.pagedCapabilities?.pageFrames !== portableWasmPagedPageFrames
        || playbackSession.pagedCapabilities?.maxChannels !== portableWasmPagedMaxChannels
      )) {
        throw new Error("Portable playback backend does not expose paged asset support.")
      }

      for (const asset of startupPrepared.graph.assets) {
        await registerGraphAsset(playbackSession, asset, compilation.snapshot, preparedStretchAssets, ordinaryDescriptors, nextEpoch)

        if (cancelled()) throw new Error("Portable browser playback startup was cancelled.")
      }

      await playbackSession.publishGraph(startupPrepared.graph.revision)

      if (cancelled()) throw new Error("Portable browser playback startup was cancelled.")
      playbackSession.setTempo?.(compilation.snapshot.bpm)
      await playbackSession.setTransport(nextEpoch, false, startupPrepared.schedule.timeOrigin.frame)

      if (cancelled()) throw new Error("Portable browser playback startup was cancelled.")
      await playbackSession.installSchedule(startupPrepared.schedule)

      if (cancelled()) throw new Error("Portable browser playback startup was cancelled.")

      const paged = await preparePagedSources({
        session: playbackSession,
        sources: startupPrepared.sources,
        preparedStretchAssets,
        ordinaryDescriptors,
        repository: stretchRepository,
        generation: nextEpoch,
        preparationCapacity: playbackSession.pagedCapabilities?.preparationCount ?? portablePagedPreparationCapacity,
        signal: preparationAbortController.signal,
      })

      const preparedSourceEvents = paged.events
      const preparations = paged.preparations
      runtimePreparations = preparations
      const ordinarySources = ordinarySourcesOf(startupPrepared.sources, preparedStretchAssets, ordinaryDescriptors)
      await replaceSourcesAtomically({
        session: playbackSession,
        revision: startupPrepared.graph.revision,
        epoch: nextEpoch,
        ordinary: ordinarySources,
        prepared: preparedSourceEvents,
      })

      if (cancelled()) throw new Error("Portable browser playback startup was cancelled.")

      if (runTransport) {
        if (
          !Number.isSafeInteger(requestedFrame)
          || requestedFrame < startupPrepared.scheduleRange.startFrame
          || requestedFrame >= startupPrepared.scheduleRange.endFrame
        ) throw new Error("Portable browser playback requested transport is outside its prepared schedule.")
        await playbackSession.setTransport(nextEpoch, true, requestedFrame)
      }

      if (cancelled()) throw new Error("Portable browser playback startup was cancelled.")

      if (sessionFault.error) throw sessionFault.error
      const warnedPositionFilters = new Set<string>()

      playbackSession.onTransportPosition?.((position) => {
        const filter = playback.active !== playbackSession
          ? "session"
          : position.epoch !== playback.epoch
            ? "epoch"
            : position.sequence <= playback.positionSequence
              ? "sequence"
              : position.frame < playback.positionFrame && position.running
                ? "frame"
                : undefined

        if (filter) {
          const warningKey = `${playback.epoch}:${filter}`

          // A retired session's or a repeated report is routine; an epoch or frame drop can leave the playhead standing still.
          if ((filter === "epoch" || filter === "frame") && !warnedPositionFilters.has(warningKey)) {
            warnedPositionFilters.add(warningKey)
            console.warn("[portable-playback] dropped transport-position", {
              filter,
              report: { epoch: position.epoch, sequence: position.sequence, frame: position.frame },
              playback: { epoch: playback.epoch, sequence: playback.positionSequence, frame: playback.positionFrame },
            })
          }

          return
        }

        playback.positionSequence = position.sequence
        playback.positionFrame = position.frame

        if (position.contextFrame !== undefined && position.latencyFrames !== undefined) {
          playback.heard = { frame: position.frame, contextFrame: position.contextFrame, latencyFrames: position.latencyFrames, startFrame: playback.startFrame }
        }

        positionEvents.notify()
        void releaseExpiredPreparations(playbackSession, position.frame).catch(() => undefined)

        for (const [kind, retry] of playback.retries) {
          if (--retry.wait > 0) continue
          playback.retries.delete(kind)
          void retry.run(retry.resubmits).catch(() => undefined)
        }

        // The refill rides the worklet's reports, not animation frames: a hidden tab runs none. A refresh in flight is shared.
        void refreshSchedule()
      })
      playbackSession.onGraphContinuity?.((message) => input.onGraphContinuity?.(message))

      if (runTransport) playbackSession.markActive()

      const runtime = {
        session: playbackSession,
        prepared: startupPrepared,
        snapshot: compilation.snapshot,
        inputs,
        projectGeneration,
        epoch: nextEpoch,
        assetGeneration: nextEpoch,
        transport: { ...transport },
        requestedFrame,
        unsubscribeFault: unsubscribeSessionFault,
        sessionFault,
        preparedStretchAssets,
        ordinaryDescriptors,
        preparations,
        ordinarySources,
        preparedSources: withPreparations(preparedSourceEvents, preparations),
        released: false,
      }

      transferredStretchOwnership = true
      playback.lastUnavailableMessage = undefined

      return runtime
    } catch (error) {
      unsubscribeSessionFault?.()

      if (session) await releasePreparations(session, runtimePreparations, nextEpoch)
      session?.dispose()

      if (!cancelled() && !isPlaybackCancellation(error)) {
        console.error("[portable-playback] start failed", error)
        reportFault(plainEngineFaultText(error), runTransport)
      }

      return undefined
    } finally {
      if (playback.startupAbortController === preparationAbortController) {
        playback.startupAbortController = undefined
      }

      if (!transferredStretchOwnership) await releasePreparedStretchAssets(preparedStretchAssets)
    }
  }

const commitRuntime = (runtime: PreparedRuntime, runTransport: boolean) => {
    playback.active = runtime.session
    deviceTap.attach(runtime.session)
    meters.attach(runtime.session)
    playback.activeProjectGeneration = runtime.projectGeneration
    playback.activeTransport = runtime.transport
    playback.positionSegments = initialPositionSegments(runtime.transport, runtime.prepared.schedule.sampleRateHz)
    playback.activeScheduleRange = runtime.prepared.scheduleRange
    playback.activeFrameSchedule = runtime.prepared.schedule
    playback.activeRevision = runtime.prepared.graph.revision
    playback.activeGraph = runtime.prepared.graph
    spectrum.attach(runtime.session)
    watchContext(input.getAudioContext() ?? undefined)
    playback.activeSnapshot = runtime.snapshot
    playback.continuation = runtime.inputs && { inputs: runtime.inputs, snapshot: runtime.snapshot }
    playback.activeOrdinarySources = runtime.ordinarySources
    playback.activeOrdinaryDescriptors = runtime.ordinaryDescriptors
    playback.activePreparedSources = runtime.preparedSources
    playback.activePreparedStretchAssets = runtime.preparedStretchAssets
    playback.activePreparations = runtime.preparations
    playback.playing = runTransport
    playback.epoch = runtime.epoch
    playback.assetGeneration = runtime.assetGeneration
    standAt(playback, runTransport ? runtime.requestedFrame : runtime.prepared.schedule.timeOrigin.frame)
    playback.positionSequence = 0
    playback.unsubscribeFault = runtime.unsubscribeFault
    playback.activeSourceSequence = runtime.prepared.sources.length === 0
      ? 0
      : runtime.prepared.sources[runtime.prepared.sources.length - 1]?.sequence ?? 0
    perfMark("daw:ready-to-play")
  }

const startAttempt = async (
    configuredTransport: LivePlaybackTransport,
    generation: number,
    projectGeneration: number,
    runTransport: boolean,
    compileContext?: LivePlaybackCompileContext,
  ): Promise<PortableStartResult> => {
    const context = input.getAudioContext()

    if (!context) {
      // A Play always answers: a context the browser has not made yet would otherwise leave the button doing nothing.
      if (runTransport) input.reportFault?.(audioOutputNotReady)

      return "unavailable"
    }

    const transport = effectiveLoopForStart(
      configuredTransport,
      Math.round(configuredTransport.playheadSec * context.sampleRate),
      context.sampleRate,
    )

    const cancelled = () => generation !== playback.lifecycleGeneration
      || projectGeneration !== (input.getProjectGeneration?.() ?? 0)

    // A kept session resumes where it stands, with the loop a start would run: a locate to the playhead, then the run.
    if (playback.active && playback.activeProjectGeneration === projectGeneration) {
      const resumed = await seek(configuredTransport.playheadSec, configuredTransport, runTransport)

      if (resumed !== "rebuild") {
        if (!cancelled()) return resumed
        void teardownSession()

        return "unavailable"
      }

      // Replaced for the same project: a live note waiting for its turn plays on the replacement.
      void releaseSession()
    }

    if (playback.active) {
      void teardownSession()
    }

    const nextEpoch = playback.epoch + 1

    const runtime = await prepareRuntime(
      transport,
      generation,
      projectGeneration,
      runTransport,
      nextEpoch,
      1,
      compileContext,
    )

    if (!runtime || cancelled()) {
      if (runtime) await releaseRuntime(runtime)

      return "unavailable"
    }

    commitRuntime(runtime, runTransport)

    return "started"
  }

const start = (transport: LivePlaybackTransport, compileContext?: LivePlaybackCompileContext): Promise<PortableStartResult> => {
    if (playback.playing) return Promise.resolve("started")

    if (playback.pendingStart) {
      if (playback.pendingStartMode === "play") return playback.pendingStart
      const previewRequest = playback.pendingStart
      const generation = playback.lifecycleGeneration
      const projectGeneration = input.getProjectGeneration?.() ?? 0

      // A preview that failed may have kept quiet about a reason it already gave; Play tries again and says why it cannot start.
      const request = previewRequest.then(() => startAttempt(transport, generation, projectGeneration, true, compileContext))

      playback.pendingStart = request
      playback.pendingStartMode = "play"
      void request.finally(() => {
        if (playback.pendingStart === request) {
          playback.pendingStart = undefined
          playback.pendingStartMode = undefined
        }
      })

      return request
    }

    const generation = playback.lifecycleGeneration
    const projectGeneration = input.getProjectGeneration?.() ?? 0
    const request = startAttempt(transport, generation, projectGeneration, true, compileContext)
    playback.pendingStart = request
    playback.pendingStartMode = "play"
    void request.finally(() => {
      if (playback.pendingStart === request) {
        playback.pendingStart = undefined
        playback.pendingStartMode = undefined
      }
    })

    return request
  }

// "started" means a session stood at `transport`'s playhead, or is playing, which this never moves. A request behind a
  // pending one asks again for its own playhead once that settles, so each caller starts at most one preparation.
const ensurePrepared = (transport: LivePlaybackTransport, compileContext?: LivePlaybackCompileContext): Promise<PortableStartResult> => {
    const generation = playback.lifecycleGeneration

    if (playback.pendingStart) {
      const again = (): Promise<PortableStartResult> => generation === playback.lifecycleGeneration
        ? ensurePrepared(transport, compileContext)
        : Promise.resolve("unavailable")

      return playback.pendingStart.then(again, again)
    }

    const context = input.getAudioContext()
    const projectGeneration = input.getProjectGeneration?.() ?? 0

    if (playback.playing || (playback.active && context && playback.activeProjectGeneration === projectGeneration
      // A Pause stops the transport on the schedule it was playing, which is not the one a start from here compiles.
      && playback.activeTransport?.state === "paused"
      && playback.positionFrame === Math.round(transport.playheadSec * context.sampleRate))) {
      return Promise.resolve("started")
    }

    // A paused session is prepared only where it stands: another playhead seeks it in place.
    const request = startAttempt(transport, generation, projectGeneration, false, compileContext)
    playback.pendingStart = request
    playback.pendingStartMode = "preview"
    void request.finally(() => {
      if (playback.pendingStart === request) {
        playback.pendingStart = undefined
        playback.pendingStartMode = undefined
      }
    })

    return request
  }

const rebuildPrepared = async (transport: LivePlaybackTransport, compileContext?: LivePlaybackCompileContext): Promise<PortableStartResult> => {
    if (!playback.active) return "unavailable"
    playback.lifecycleGeneration += 1
    playback.transportIntent += 1
    playback.pendingStart = undefined
    playback.pendingStartMode = undefined
    playback.refreshPromise = undefined
    playback.startupAbortController?.abort()
    playback.startupAbortController = undefined
    await teardownSession()

    return ensurePrepared(transport, compileContext)
  }

const pause = async (playheadSec: number) => {
    playback.transportIntent += 1
    playback.startupAbortController?.abort()
    playback.startupAbortController = undefined
    // A locate in flight finishes its burst without running; the pause then stops it at the epoch it left.
    await playback.seekTail
    const session = playback.active

    if (!session || !playback.playing) return

    if (playback.recording) throw new Error("Portable recording must stop before playback can pause.")
    const context = input.getAudioContext()

    if (!context) throw new Error("Portable audio context is unavailable.")

    try {
      await session.setTransport(playback.epoch, false, Math.round(playheadSec * context.sampleRate))
      standAt(playback, Math.round(playheadSec * context.sampleRate))
      // The transport now stands at the arrangement frame itself.
      playback.positionSegments = []

      if (playback.active === session) {
        playback.playing = false
        positionEvents.notify()
        meters.reset()
        spectrum.reset()
      }
    } catch (error) {
      if (playback.active === session) {
        input.reportFault?.(error instanceof Error ? error.message : "Portable browser playback could not pause.")
        await teardownSession()
      }

      throw error
    }
  }

  return { ensurePrepared, start, pause, rebuildPrepared }
}

export type PlaybackStart = ReturnType<typeof createPlaybackStart>
