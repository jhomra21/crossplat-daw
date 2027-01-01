import { LIVE_SCHEDULE_HORIZON_SEC } from "@daw-browser/audio-engine/audio-engine"
import type { AudioCoreGraphSnapshot } from "@daw-browser/audio-core-contract"
import type { PreparedPortableSession } from "@daw-browser/audio-engine/portable-session-compiler"
import { portableWasmMaxPendingEvents, portableWasmPagedPageFrames } from "@daw-browser/audio-engine/portable-wasm-protocol"
import { effectiveLoopForStart, loopFramesForTransport, shiftLoopByFrames } from "@daw-browser/audio-engine/loop-frame-schedule"
import type { LivePlaybackTransport } from "~/lib/live-playback-snapshot"
import { instrumentLiveParameters } from "@daw-browser/audio-engine/instrument-live-state"
import {
  fitScheduleWindow,
  maxScheduleEvents,
  scheduleEventsTooLarge,
  windowTooLarge,
  minScheduleWindowSec,
  resolveOrdinaryDescriptors,
  preparedSession,
} from "~/lib/portable-playback-assets"
import { unplayableOf } from "@daw-browser/audio-engine/portable-clip-projector"
import { withAcceptedLiveInstrumentValues, keepsInstrumentVoices, reconcileAtSeam } from "~/lib/portable-snapshot-reconcile"
import {
  registerGraphAsset,
  releasePreparations,
  preparePagedSources,
  withPreparations,
  ordinarySourcesOf,
  fitPagedWindow,
  pagedWindowRoom,
  loopWindowBoundaries,
  replaceSourcesAtomically,
} from "~/lib/portable-paged-sources"
import { type PortableStartResult, type PortableAdoptionResult, type PortableAdoptionAttemptResult, positionSegmentIndex, arrangementFrameAt, type AdoptionLoop, maxAdoptionResubmits, portablePagedPreparationCapacity, type AdoptionCache, type PortableControllerContext, safeProjectGeneration, retryWaitReports, arrangementFrame } from "~/lib/portable-playback-state"
import type { SessionLifecycle } from "~/lib/portable-playback-session"
import { editNotAppliedText, isPlaybackCancellation, plainEngineFaultText } from "~/lib/engine-fault-text"

// The worklet rendered past the end of the window a refresh extends: the extension would have missed its first events.
class LateRefreshError extends Error {}

// A late refresh runs again from where the playhead is. The second one starts past the old window's end, which is not late, so
// the count only guards the day that stops being true.
const maxLateRefreshRetries = 2

const scheduleLeadSec = (horizonSec: number) => Math.min(5, Math.max(0.05, horizonSec * 0.25))

// Rendered frames between the last position report and the seam an adoption publishes at. The playing position is up to a
// report interval past the last report (the worklet reports every sampleRate / 20 rendered frames); on top of that the seam
// covers the slowest recent round trip from choosing a seam to the publish reaching the worklet, and two render quanta for
// the message itself. A seam that is still too near answers late, and the resubmit chooses a later one.
const maxAdoptionSeamLeadSec = 0.25

const renderQuantumFrames = 128

const recentSeamRoundTripCount = 32

// What a session's first adoption assumes, as the native bound lead does (25 ms).
const coldSeamRoundTripMs = 25

const adoptionSeamLeadFrames = (sampleRate: number, roundTripsMs: readonly number[]) => {
  const slowest = [...roundTripsMs].sort((a, b) => a - b)[Math.ceil(0.99 * roundTripsMs.length) - 1] ?? coldSeamRoundTripMs

  return Math.min(
    Math.round(maxAdoptionSeamLeadSec * sampleRate),
    Math.floor(sampleRate / 20) + Math.ceil(slowest * sampleRate / 1000) + 2 * renderQuantumFrames,
  )
}

// A search for a window that fits starts at twice the one that plays, which did: a dense section is not measured from the full
// horizon every time, and after it the window doubles back up to the horizon. A start or a seek sets the range it plays, and
// ends it at a loop's end however near that is, so a window of a few milliseconds says nothing about what fits.
const minSearchStartSec = 1

const searchStartFrames = (range: { startFrame: number; endFrame: number }, horizonFrames: number, sampleRate: number) =>
  Math.min(horizonFrames, Math.max(minSearchStartSec * sampleRate, 2 * (range.endFrame - range.startFrame)))

export const createPlaybackSchedule = ({ input, stretchRepository, playback }: PortableControllerContext, lifecycle: SessionLifecycle) => {
  const { releaseExpiredPreparations, compileSnapshot, compileContinuation, teardownSession, disposeAdoptionCache, prepareCandidateStretch, releasePreparedStretchAssets } = lifecycle

const refresh = (lateRetriesLeft: number): Promise<PortableStartResult> => {
    // An adoption in flight owns the session's revision and schedule; the next tick refreshes after it.
    if (!playback.playing || !playback.active || playback.refreshPromise || playback.adopting || playback.pendingSeeks > 0) return playback.refreshPromise ?? Promise.resolve<PortableStartResult>("started")

    if (playback.refreshFaultedIntent === playback.transportIntent) return Promise.resolve("started")
    const blocked = playback.refreshBlockedUntil

    if (blocked && blocked.schedule === playback.activeFrameSchedule && playback.positionFrame < blocked.frame) return Promise.resolve("started")
    const context = input.getAudioContext()

    if (!context) return Promise.resolve("started")
    const horizonSec = input.scheduleHorizonSec ?? LIVE_SCHEDULE_HORIZON_SEC
    const leadSec = scheduleLeadSec(horizonSec)
    const currentFrame = playback.positionFrame
    const range = playback.activeScheduleRange

    // A window that dense notes or a ramp cut short is refilled once half of it has played.
    if (!range || range.endFrame - currentFrame > Math.min(Math.round(leadSec * context.sampleRate), Math.floor((range.endFrame - range.startFrame) / 2))) {
      return Promise.resolve("started")
    }

    const previousSession = playback.active
    const generation = playback.lifecycleGeneration
    const projectGeneration = input.getProjectGeneration?.() ?? 0
    const intent = playback.transportIntent
    const refreshAbortController = new AbortController()
    playback.startupAbortController = refreshAbortController
    const owned = () => generation === playback.lifecycleGeneration && projectGeneration === (input.getProjectGeneration?.() ?? 0) && playback.active === previousSession
    // A Pause or a newer Play since the refresh began made it a refresh of a transport that no longer exists.
    const current = () => owned() && intent === playback.transportIntent && playback.playing

    // The host's Pause settles a take and keeps the position the audio stopped at. It runs on its own: a seek queued behind
    // this refresh would make a Pause awaited here wait on the refresh that waits on it.
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a caught value is unknown by construction; this is where it is read
    const fault = (error: unknown, rolledBackFrom?: unknown): Promise<void> => {
      if (!current() || isPlaybackCancellation(error, refreshAbortController.signal)) return Promise.resolve()
      playback.refreshFaultedIntent = intent

      if (rolledBackFrom === undefined) console.error("[portable-playback] schedule refresh failed", error)
      else console.error("[portable-playback] schedule refresh failed", rolledBackFrom, "and its rollback failed", error)
      const message = plainEngineFaultText(error)

      if (!input.onRefreshFault) {
        input.reportFault?.(message)

        return Promise.resolve()
      }

      return input.onRefreshFault(message).catch(() => undefined)
    }

    const arrangementNow = arrangementFrame(playback)

    const transport: LivePlaybackTransport = {
      ...(playback.activeTransport ?? {
        state: "playing",
        loopEnabled: false,
        loopStartSec: 0,
        loopEndSec: 0,
      }),
      state: "playing",
      playheadSec: arrangementNow / context.sampleRate,
    }

    // The window plays the arrangement from here at the raw frame the session stands on, with the loop shifted by how far
    // raw runs ahead of the arrangement, as an adoption's schedule does.
    const runLoop = effectiveLoopForStart(transport, arrangementNow, context.sampleRate)
    const windowTransport: LivePlaybackTransport = { ...transport, ...shiftLoopByFrames(runLoop, currentFrame - arrangementNow, context.sampleRate) }

    const request: Promise<PortableStartResult | "late"> = (async (): Promise<PortableStartResult | "late"> => {
      const nextEpoch = playback.epoch
      await releaseExpiredPreparations(previousSession, currentFrame)

      // What a refused edit prepared pins pages this window may need, and what plays comes first: the resubmit prepares its
      // sources again, from pages that are mostly still resident.
      if (playback.adoptionCache) {
        const { preparations } = playback.adoptionCache
        playback.adoptionCache = { ...playback.adoptionCache, preparations: [] }
        await releasePreparations(previousSession, preparations, playback.assetGeneration)
      }

      playback.activeOrdinarySources = playback.activeOrdinarySources.filter((source) => source.stopFrame > currentFrame)
      playback.activePreparedSources = playback.activePreparedSources.filter((source) => !source.preparation.released)
      const baselineOrdinarySources = playback.activeOrdinarySources
      const baselinePreparedSources = playback.activePreparedSources
      const baselineSchedule = playback.activeFrameSchedule
      const baselineScheduleRange = playback.activeScheduleRange
      const baselinePreparations = playback.activePreparations
      const baselineEndFrame = playback.activeScheduleRange?.endFrame ?? currentFrame
      const compilation = await compileContinuation(transport)

      if (
        !current()
        || !compilation.supported
        || compilation.snapshot.revision !== playback.activeRevision
      ) return "unavailable"
      const extensionStartFrame = baselineEndFrame
      const pageSec = portableWasmPagedPageFrames / context.sampleRate
      // The old window's rest is compiled again, so the search starts far enough past it to extend it. A late report can come
      // after that window ended, which leaves no rest.
      const requestedExtensionSec = (searchStartFrames(range, Math.round(horizonSec * context.sampleRate), context.sampleRate) + Math.max(0, extensionStartFrame - currentFrame)) / context.sampleRate
      // An adoption shortens the window its schedule covers, not the sources the session holds: those reach past
      // `extensionStartFrame`, and the compile from there lists them again.
      const held = new Set([...baselineOrdinarySources, ...baselinePreparedSources].map((source) => `${source.sourceNodeId}:${source.startFrame}`))

      const restoreBaseline = async () => {
        if (!baselineSchedule) throw new Error("Portable scheduler cannot roll back a failed refresh.")
        await replaceSourcesAtomically({
          session: previousSession,
          revision: baselineSchedule.revision,
          epoch: nextEpoch,
          ordinary: baselineOrdinarySources,
          prepared: baselinePreparedSources,
        })
        await previousSession.installSchedule(baselineSchedule)
      }

      let prepared: Extract<PreparedPortableSession, { supported: true }> | undefined
      let paged: Awaited<ReturnType<typeof preparePagedSources>> | undefined
      let extensionSources: Extract<PreparedPortableSession, { supported: true }>["sources"] = []

      try {
        // The search for a window that fits and the page fit after it compile the same lengths.
        const compiledWindows = new Map<number, PreparedPortableSession>()

        const compileWindow = (candidateHorizonSec: number) => {
          const compiled = compiledWindows.get(candidateHorizonSec) ?? preparedSession(
            { ...compilation.snapshot, transport: windowTransport },
            context.sampleRate,
            nextEpoch,
            safeProjectGeneration(projectGeneration),
            candidateHorizonSec,
            playback.activeSourceSequence + 1,
            playback.activePreparedStretchAssets,
            undefined,
            playback.activeOrdinaryDescriptors,
            currentFrame,
            // A clip or loop slice the old window cut goes on past its end: the rest is listed from there.
            { emitFromFrame: extensionStartFrame },
          )

          compiledWindows.set(candidateHorizonSec, compiled)

          return compiled
        }

        const fitted = fitScheduleWindow(requestedExtensionSec, compileWindow, scheduleEventsTooLarge)

        const fit = await fitPagedWindow({
          horizonSec: fitted.horizonSec,
          pageSec,
          maxSources: portableWasmMaxPendingEvents - baselineOrdinarySources.length - baselinePreparedSources.length,
          minEndFrame: extensionStartFrame,
          boundaries: loopWindowBoundaries(extensionStartFrame, currentFrame, loopFramesForTransport(windowTransport, context.sampleRate), context.sampleRate),
          isNew: (source) => source.startFrame >= extensionStartFrame && !held.has(`${source.sourceNodeId}:${source.startFrame}`),
          compile: (candidateHorizonSec) => {
            const candidate = compileWindow(candidateHorizonSec)

            // A shorter window holds fewer sources and events: the worklet takes at most that many of each.
            if (windowTooLarge(candidate)) return "too-large"

            return candidate.supported
              && candidate.graph.revision === playback.activeRevision
              && !candidate.graph.assets.some((asset) => !playback.activeGraph?.assets.some((current) => current.assetId === asset.assetId))
              ? candidate : undefined
          },
          room: pagedWindowRoom({
            session: previousSession,
            preparedStretchAssets: playback.activePreparedStretchAssets,
            ordinaryDescriptors: playback.activeOrdinaryDescriptors,
            preparationCapacity: previousSession.pagedCapabilities?.preparationCount ?? portablePagedPreparationCapacity,
          }),
          prepare: (sources) => preparePagedSources({
            session: previousSession,
            sources,
            preparedStretchAssets: playback.activePreparedStretchAssets,
            ordinaryDescriptors: playback.activeOrdinaryDescriptors,
            repository: stretchRepository,
            generation: playback.assetGeneration,
            preparationCapacity: previousSession.pagedCapabilities?.preparationCount ?? portablePagedPreparationCapacity,
            baselinePreparationCount: baselinePreparations.length,
            signal: refreshAbortController.signal,
            pinnedPageKeys: new Set(baselinePreparations.flatMap((preparation) => preparation.pageKeys)),
          }),
        })

        if (fit === "refused") return "unavailable"

        // Nothing was installed: the next tick tries again, with the pages released since, until the old window is within
        // the rollover margin and an extension could no longer land before it ends.
        if (fit === "no-extension" && baselineEndFrame - currentFrame > adoptionSeamLeadFrames(context.sampleRate, playback.seamRoundTripsMs)) {
          const nextStopFrame = Math.min(...baselinePreparedSources.map((source) => source.stopFrame).filter((frame) => frame > currentFrame))

          // A seek or an adoption installs another schedule, which lifts the block.
          if (baselineSchedule && Number.isFinite(nextStopFrame)) playback.refreshBlockedUntil = { schedule: baselineSchedule, frame: nextStopFrame }

          return "started"
        }

        if (fit === "no-fit" || fit === "no-extension") throw new Error("Portable schedule refresh could not fit the pinned page horizon.")
        prepared = fit.candidate
        paged = fit.paged
        extensionSources = fit.sources
        const ordinarySources = ordinarySourcesOf(extensionSources, playback.activePreparedStretchAssets, playback.activeOrdinaryDescriptors)
        await replaceSourcesAtomically({
          session: previousSession,
          revision: prepared.graph.revision,
          epoch: nextEpoch,
          ordinary: [...baselineOrdinarySources, ...ordinarySources],
          prepared: [...baselinePreparedSources.map((source) => ({
            ...source,
            preparationId: source.preparation.id,
          })), ...paged.events],
        })

        // The worklet rendered past the old end while the refresh worked: the extension would miss its first events. A refresh
        // that starts already past it is a late tick (a throttled tab), and refreshing from the current position recovers it.
        if (currentFrame <= baselineEndFrame && playback.positionFrame > baselineEndFrame) throw new LateRefreshError()
        await previousSession.installSchedule(prepared.schedule)

        if (!current()) throw new Error("Portable schedule refresh was cancelled.")
        playback.activeScheduleRange = prepared.scheduleRange
        playback.activeFrameSchedule = prepared.schedule
        playback.activePreparations = [...baselinePreparations, ...paged.preparations]
        playback.activeOrdinarySources = [...baselineOrdinarySources, ...ordinarySources]
        playback.activePreparedSources = [...baselinePreparedSources, ...withPreparations(paged.events, paged.preparations)]
        playback.activeSourceSequence = extensionSources.length === 0
          ? playback.activeSourceSequence
          : extensionSources[extensionSources.length - 1]?.sequence ?? playback.activeSourceSequence
        playback.activeTransport = { ...transport }

        return "started"
      } catch (error) {
        // A session another transport or lifecycle owns holds its own schedule.
        if (!owned()) return "unavailable"

        try {
          await restoreBaseline()
          playback.activePreparations = baselinePreparations
          playback.activeOrdinarySources = baselineOrdinarySources
          playback.activePreparedSources = baselinePreparedSources
          playback.activeScheduleRange = baselineScheduleRange
          playback.activeFrameSchedule = baselineSchedule
        } catch (rollbackError) {
          if (!owned()) return "unavailable"
          // The fault's Pause settles a take on this session before the session goes.
          void fault(rollbackError, error)
            .then(() => owned() ? teardownSession() : undefined)

          return "unavailable"
        }

        if (paged) {
          await releasePreparations(previousSession, paged.preparations, playback.assetGeneration)

          if (!owned()) return "unavailable"
          // A source the rollback cut fades out on its preparation, which is still in use then: the position reports release it.
          playback.activePreparations = [
            ...playback.activePreparations,
            ...paged.preparations.filter((preparation) => !preparation.released).map((preparation) => ({ ...preparation, stopFrame: playback.positionFrame })),
          ]
        }

        if (error instanceof LateRefreshError && lateRetriesLeft > 0) return "late"
        void fault(error)

        return "unavailable"
      }
    })().catch((cause: unknown): PortableStartResult => {
      void fault(cause)

      return "unavailable"
    }).finally(() => {
      if (playback.startupAbortController === refreshAbortController) {
        playback.startupAbortController = undefined
      }
    })

    const settled: Promise<PortableStartResult> = request.then((result) => {
      if (result !== "late") return result
      playback.refreshPromise = undefined

      return refresh(lateRetriesLeft - 1)
    })

    playback.refreshPromise = settled
    void settled.finally(() => {
      if (playback.refreshPromise === settled) playback.refreshPromise = undefined
    })

    return settled
  }

const refreshSchedule = () => refresh(maxLateRefreshRetries)

// Native adoption on the portable session: prepare the window of the newest desired state, then choose a seam at most a
  // quarter second ahead of the rendered position, compile from it, reconcile the notes sounding there against the schedule
  // they started in, and install and publish at exactly that frame on the same core. A refused or late publication is retryable; content the
  // session cannot carry is unsupported. A paused session adopts the same way at the frame it stands on.
  const adoptLive = async (loop: AdoptionLoop): Promise<PortableAdoptionAttemptResult> => {
    // A locate of a running transport rebuilds the schedule the adoption would reconcile against; the follow adopts again after it.
    if (playback.playing && playback.pendingSeeks > 0) return "unavailable"

    while (playback.refreshPromise) await playback.refreshPromise
    const session = playback.active
    const audioContext = input.getAudioContext()
    const previous = playback.activeSnapshot
    const schedule = playback.activeFrameSchedule
    const range = playback.activeScheduleRange
    const transport = playback.activeTransport
    const revision = playback.activeRevision
    const fingerprint = input.fingerprintSnapshot

    if (!session || !audioContext || !previous || !schedule || !range || !transport || revision === undefined) return "unavailable"

    if (!fingerprint) {
      console.error("[portable-playback] defect: the controller has no fingerprintSnapshot, so no edit can be adopted")

      return "unavailable"
    }

    const generation = playback.lifecycleGeneration
    const intent = playback.transportIntent
    const wasPlaying = playback.playing
    const inputs = input.compileInputs?.()
    const current = () => playback.active === session && playback.playing === wasPlaying && generation === playback.lifecycleGeneration && intent === playback.transportIntent

    // A compile that throws has changed nothing, and an edit that cannot be installed leaves the old graph playing for
    // the next adoption to retry; a rebuild would end the take and gap the audio for an edit the user expects to hear
    // without either.
    const failed = (reason: string, result: "failed" | "unsupported" = "failed"): PortableAdoptionAttemptResult => {
      if (!current()) return "unavailable"
      playback.adoptionRefusal = reason

      // Nothing retries what the session cannot carry, so it is said here, once however often the follow asks again.
      if (result === "unsupported" && (inputs === undefined || inputs !== playback.noticedInputs)) {
        playback.noticedInputs = inputs
        input.reportFault?.(editNotAppliedText, { retainPlayback: true })
      }

      return result
    }

    const sampleRate = audioContext.sampleRate
    const projectGeneration = safeProjectGeneration(playback.activeProjectGeneration ?? 0)
    const publishing = Promise.withResolvers<PortableAdoptionAttemptResult>()
    let attempt: AdoptionCache | undefined
    let committed = false
    playback.adopting = true

    try {
      // A run keeps its loop off while the playhead is at or past the loop's end, as a start would. A take keeps the loop
      // it runs with: its refresh reads raw frames as arrangement frames and stops at a loop, so the follow adopts the
      // loop edit once the take has ended.
      const arrangementNow = arrangementFrame(playback)
      const adoptedLoop = effectiveLoopForStart(playback.recording ? previous.transport : loop, arrangementNow, sampleRate)
      const loopKey = (candidate: AdoptionLoop) => JSON.stringify(loopFramesForTransport(candidate, sampleRate))
      playback.adoptionChangesLoop = loopKey(adoptedLoop) !== loopKey(effectiveLoopForStart(previous.transport, arrangementNow, sampleRate))

      const compilation = await compileSnapshot({
        ...transport, ...adoptedLoop, state: wasPlaying ? "playing" : "paused", playheadSec: arrangementNow / sampleRate,
      }, { liveAdoption: true })

      if (!current()) return "unavailable"

      if (!compilation.supported) return failed(compilation.reasons.join(" "), "unsupported")
      const next = compilation.snapshot
      const desired = fingerprint(next)

      if (playback.adoptionCache && playback.adoptionCache.fingerprint !== desired) await disposeAdoptionCache(session)

      if (desired === fingerprint(previous)) {
        playback.adoptionRefusal = undefined

        return "unchanged"
      }

      // This attempt owns what the failed one kept; a failed attempt hands it on again.
      const owned: AdoptionCache = { fingerprint: desired, preparations: playback.adoptionCache?.preparations ?? [], assets: playback.adoptionCache?.assets ?? [], stretch: playback.adoptionCache?.stretch }
      playback.adoptionCache = undefined
      attempt = owned
      // The candidate's Stretch artifacts are prepared at its tempo and placement, as native prepares them. The
      // seam is chosen after this, so a slow preparation spends none of its lead.

      if (!owned.stretch) {
        owned.stretch = await prepareCandidateStretch(next, projectGeneration)
      }

      if (!owned.stretch || !current()) return "unavailable"

      // The candidate's assets: the Stretch artifacts it prepared, and the session's own with what the edit added.
      const resolved = await resolveOrdinaryDescriptors(next, input.resolveSource, undefined, playback.activeOrdinaryDescriptors, owned.stretch)
      const resources = { preparedStretchAssets: owned.stretch, ordinaryDescriptors: resolved.descriptors }

      if (!current()) return "unavailable"
      input.reportUnplayable?.(unplayableOf(next.unplayable, resolved.unplayable))
      // From here live sends wait for the publish and so reach the revision that carries them; sends already in
      // flight settle first, so the candidate holds every live value the session accepted while the compile ran.
      playback.adoptionPublish = publishing.promise
      await Promise.all(playback.liveInstrumentSends)

      if (!current()) return "unavailable"
      const folded = withAcceptedLiveInstrumentValues(next, previous, playback.activeSnapshot ?? previous)

      // The schedule plays the arrangement from `arrangementAt` at raw frame `rawFrame`, with the loop as given.
      const compileFrom = (rawFrame: number, arrangementAt: number, scheduleLoop: AdoptionLoop, horizonFrames: number, graphOnly = false) => preparedSession(
        { ...folded, revision: revision + 1, transport: { ...folded.transport, ...scheduleLoop, playheadSec: arrangementAt / sampleRate } },
        sampleRate, playback.epoch, projectGeneration, horizonFrames / sampleRate, 1, resources.preparedStretchAssets, undefined, resources.ordinaryDescriptors, rawFrame, { graphOnly })

      const minWindowFrames = Math.round(minScheduleWindowSec * sampleRate)
      // The graph does not depend on the window, so it is prepared first and the seam is chosen after that round trip. No source
      // window is compiled for it: the seam decides which sources play. The old window may have played out by now, so its rest
      // is no length to compile.
      const provisional = compileFrom(playback.positionFrame, arrangementNow, folded.transport, minWindowFrames, true)

      if (!provisional.supported) return failed(provisional.reasons.join(" "), "unsupported")
      await session.prepareGraph(provisional.graph)

      if (!current()) return "unavailable"
      // The worklet resolves instrument zones and sources by asset id when it publishes, so what the edit added is
      // registered before the seam is chosen: registering takes time the seam's lead must not lose. The old assets stay
      // registered while the old sources play, and are released after the seam (retiredAssets).
      const registered = new Set([...(playback.activeGraph?.assets ?? []).map((asset) => asset.assetId), ...owned.assets])

      for (const asset of provisional.graph.assets) {
        if (registered.has(asset.assetId)) continue
        await registerGraphAsset(session, asset, next, resources.preparedStretchAssets, resources.ordinaryDescriptors, playback.assetGeneration)
        owned.assets = [...owned.assets, asset.assetId]

        if (!current()) return "unavailable"
      }

      const keepsVoices = (trackId: string) =>
        keepsInstrumentVoices(previous.mixer.fx.trackFx?.[trackId]?.instrument, folded.mixer.fx.trackFx?.[trackId]?.instrument)

      const knobsOf = (graph: AudioCoreGraphSnapshot, trackId: string) => {
        const instrument = graph.nodes.find((node) => node.id === trackId)?.instrument

        return instrument ? instrumentLiveParameters(instrument) : []
      }

      const candidateTrackIds = new Set(folded.tracks.map((track) => track.id))
      const hasTrack = (trackId: string) => candidateTrackIds.has(trackId)
      const provisionalGraph = JSON.stringify(provisional.graph)

      // What the session would play from raw frame `fromFrame` on. Raw frames run on through a loop, so the arrangement position
      // there is rarely the raw frame. The schedule is compiled in raw frames: its loop is shifted by the difference, and the
      // loop is off for the run when the arrangement position is at or past the loop's end.
      const windowFrom = (fromFrame: number, horizonFrames: number) => {
        const arrangement = arrangementFrameAt(playback.positionSegments, fromFrame)
        const deltaFrames = fromFrame - arrangement

        // The recording refresh reads raw frames as arrangement frames.
        if (playback.recording && deltaFrames !== 0) return { refusal: failed("A take cannot adopt past a loop jump.") }
        const runLoop = effectiveLoopForStart(folded.transport, arrangement, sampleRate)
        const scheduleLoop: AdoptionLoop = shiftLoopByFrames(runLoop, deltaFrames, sampleRate)
        const candidate = compileFrom(fromFrame, arrangement, scheduleLoop, horizonFrames)

        if (!candidate.supported) {
          // Too many sources is a length that does not fit, not content the session cannot carry: the searches shorten it.
          return windowTooLarge(candidate)
            ? { misfit: candidate.reasons.join(" ") }
            : { refusal: failed(candidate.reasons.join(" "), "unsupported") }
        }

        // A graph that depends on the origin leaves nothing to publish.
        if (JSON.stringify(candidate.graph) !== provisionalGraph) return { refusal: failed("The graph compiled at the seam differs from the prepared one.") }
        const adopted = reconcileAtSeam({ previous: schedule, next: candidate.schedule, seamFrame: fromFrame, keepsVoices, hasTrack, knobs: (trackId) => knobsOf(candidate.graph, trackId) })

        if (adopted.events.length > maxScheduleEvents) {
          return { misfit: `The schedule holds ${adopted.events.length} events in ${(horizonFrames / sampleRate).toFixed(2)} s, more than ${maxScheduleEvents}.` }
        }

        return { candidate, adopted, deltaFrames, runLoop, scheduleLoop }
      }

      const preparePages = (sources: Parameters<typeof preparePagedSources>[0]["sources"], reusable: AdoptionCache["preparations"]) => preparePagedSources({
        session,
        sources,
        ...resources,
        repository: stretchRepository,
        generation: playback.assetGeneration,
        preparationCapacity: session.pagedCapabilities?.preparationCount ?? portablePagedPreparationCapacity,
        baselinePreparationCount: playback.activePreparations.length,
        pinnedPageKeys: new Set(playback.activePreparations.flatMap((preparation) => preparation.pageKeys)),
        reusable,
      })

      // Finding a window that fits and reading its pages takes longer than a seam may lead, so both are done from the
      // position before the seam is chosen. The window shrinks until the schedule fits what the worklet installs and its
      // paged sources fit the pages and preparations the session holds beside the active ones; the next refresh extends it.
      // It reaches for the old end, or for a full horizon when that is within the refresh's lead: that is where an edit the
      // refresh refused lands, and no refresh can extend the schedule until this adoption has carried the edit.
      const originFrame = playback.positionFrame
      const seamLeadFrames = () => wasPlaying ? adoptionSeamLeadFrames(sampleRate, playback.seamRoundTripsMs) : 0
      const expectedLeadFrames = seamLeadFrames()
      const horizonSec = input.scheduleHorizonSec ?? LIVE_SCHEDULE_HORIZON_SEC
      const oldWindowFrames = range.endFrame - originFrame - expectedLeadFrames
      const startWindowFrames = searchStartFrames(range, oldWindowFrames > Math.round(scheduleLeadSec(horizonSec) * sampleRate) ? oldWindowFrames : Math.round(horizonSec * sampleRate), sampleRate)
      let misfit = "No schedule window is left to try."
      let windowFrames = 0

      for (let frames = startWindowFrames; windowFrames === 0 && frames > minWindowFrames; frames = Math.floor(frames / 2)) {
        const window = windowFrom(originFrame, expectedLeadFrames + frames)

        if (window.refusal) return window.refusal

        if (!window.candidate) {
          misfit = window.misfit
          continue
        }

        try {
          owned.preparations = (await preparePages(window.candidate.sources, owned.preparations)).preparations
          windowFrames = frames
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes("requires ")) throw error
          misfit = error.message
        }
      }

      if (!current()) return "unavailable"

      if (windowFrames === 0) return failed(misfit)

      // From here the lead covers one compile, the install and the publish. A stopped transport has no publish race: the seam
      // is where it stands and the publish below is immediate.
      const leadFrames = seamLeadFrames()
      const seamChosenAt = performance.now()
      const seamFrame = playback.positionFrame + leadFrames
      const remainingFrames = originFrame + expectedLeadFrames + windowFrames - seamFrame

      const recordSeamRoundTrip = () => {
        playback.seamRoundTripsMs = [...playback.seamRoundTripsMs, performance.now() - seamChosenAt].slice(-recentSeamRoundTripCount)
      }

      if (wasPlaying) console.debug(`[portable-playback] adoption seam ${leadFrames} frames ahead of the last report (clamp ${Math.round(maxAdoptionSeamLeadSec * sampleRate)})`)

      // What is left would end before a refresh could extend it. The resubmit finds the pages resident.
      if (remainingFrames < windowFrames / 2) return failed("Preparing the window took more than half of it.")
      let atSeam = windowFrom(seamFrame, remainingFrames)

      // The notes and values that sound at the seam are listed again there, which can take a full schedule past the limit.
      for (let frames = Math.floor(remainingFrames / 2); atSeam.misfit && frames > minWindowFrames; frames = Math.floor(frames / 2)) atSeam = windowFrom(seamFrame, frames)

      if (atSeam.refusal) return atSeam.refusal

      if (!atSeam.candidate) return failed(atSeam.misfit)
      const { candidate, adopted, deltaFrames, runLoop, scheduleLoop } = atSeam
      const paged = await preparePages(candidate.sources, owned.preparations)
      owned.preparations = paged.preparations
      await session.installSchedule(adopted)

      if (!current()) return "unavailable"
      // Once posted, the publish decides which revision the worklet plays, whatever the transport did meanwhile.
      const graph = playback.activeGraph
      playback.activeRevision = candidate.graph.revision
      playback.activeGraph = candidate.graph
      const ordinary = ordinarySourcesOf(candidate.sources, resources.preparedStretchAssets, resources.ordinaryDescriptors)
      // The sources travel with the publish: the worklet swaps them in with the graph, so no block plays one without the other.
      const sources = { epoch: playback.epoch, ordinary, prepared: paged.events }
      recordSeamRoundTrip()

      const published = session.publishGraph(candidate.graph.revision, wasPlaying ? { requireContinuity: true, publicationFrame: seamFrame, sources } : { requireContinuity: true, sources }).then((): PortableAdoptionAttemptResult => {
        if (playback.active !== session) return "unavailable"

        // Tempo-synced effects follow the project tempo the transport carries, as native restates it with an adopted tempo edit.
        if (folded.bpm !== playback.activeSnapshot?.bpm) session.setTempo?.(folded.bpm)

        // The compiled schedule, not the installed one: it still holds the note-on of a voice that continues from before
        // the seam, which the next reconcile needs to know that voice sounds.
        playback.activeFrameSchedule = candidate.schedule
        playback.activeScheduleRange = candidate.scheduleRange
        playback.activeSnapshot = {
          ...folded,
          revision: candidate.graph.revision,
          transport: { ...folded.transport, loopEnabled: runLoop.loopEnabled },
        }
        playback.continuation = inputs && { inputs, snapshot: playback.activeSnapshot }
        playback.activeTransport = { ...transport, loopEnabled: runLoop.loopEnabled, loopStartSec: runLoop.loopStartSec, loopEndSec: runLoop.loopEndSec }
        playback.positionSegments = [
          ...playback.positionSegments.slice(positionSegmentIndex(playback.positionSegments, playback.positionFrame - sampleRate)),
          { fromFrame: seamFrame, loop: loopFramesForTransport(scheduleLoop, sampleRate), deltaFrames },
        ]
        // The old sources stop at the seam, so their preparations end there; the position reports release them once the
        // position reaches it, and a paused session is at it already.
        playback.activePreparations = [
          ...playback.activePreparations.map((preparation) => ({ ...preparation, stopFrame: Math.min(preparation.stopFrame, seamFrame) })),
          ...paged.preparations,
        ]
        const candidateAssets = new Set(candidate.graph.assets.map((asset) => asset.assetId))
        playback.retiredAssets = [
          ...playback.retiredAssets,
          ...(graph?.assets ?? []).filter((asset) => !candidateAssets.has(asset.assetId)).map((asset) => ({ assetId: asset.assetId, seamFrame })),
        ]
        playback.activeOrdinarySources = ordinary
        playback.activePreparedSources = withPreparations(paged.events, paged.preparations)
        playback.activeSourceSequence = candidate.sources.at(-1)?.sequence ?? 0
        playback.retiredStretch = [...playback.retiredStretch, { assets: playback.activePreparedStretchAssets, seamFrame }]
        playback.activePreparedStretchAssets = resources.preparedStretchAssets
        playback.activeOrdinaryDescriptors = resources.ordinaryDescriptors
        committed = true
        playback.adoptionRefusal = undefined
        void releaseExpiredPreparations(session, playback.positionFrame).catch(() => undefined)

        return "adopted"
      }, (cause: Error): PortableAdoptionAttemptResult => {
        // A refusal, or a publication that came too late, leaves the worklet on the revision it plays; so does the session.
        // A late answer arrives after the seam: the time it took is what the seam had to cover, so the resubmit's seam
        // is chosen with it.
        recordSeamRoundTrip()

        if (playback.active === session) {
          playback.activeRevision = revision
          playback.activeGraph = graph
        }

        return failed(cause.message)
      })

      publishing.resolve(published)

      return await published
    } catch (error) {
      return isPlaybackCancellation(error) ? "unavailable" : failed(error instanceof Error ? error.message : String(error))
    } finally {
      if (attempt && !committed) {
        if (playback.active === session) playback.adoptionCache = attempt
        else void releasePreparedStretchAssets(attempt.stretch ?? [])
      }

      playback.adopting = false
      playback.adoptionChangesLoop = false
      publishing.resolve("unavailable")
      playback.adoptionPublish = undefined
    }
  }

// At most one adoption runs and one waits; the waiting one compiles when it starts, so it carries the newest edit.
  const adoptQueued = (loop: AdoptionLoop): Promise<PortableAdoptionAttemptResult> => {
    playback.latestLoop = loop

    if (playback.adoptionQueued) return playback.adoptionQueued

    // On a paused session nothing would adopt again, so an adoption runs after the locates queued before it. A locate waits for
    // the adoptions queued before it, so neither can wait for the other.
    const located = playback.seekTail

    const run = playback.adoptionTail.then(() => playback.playing ? undefined : located).then(() => {
      playback.adoptionQueued = undefined

      return adoptLive(playback.latestLoop)
    })

    playback.adoptionQueued = run
    playback.adoptionTail = run.catch(() => undefined)

    return run
  }

const settleAdoption = (result: PortableAdoptionAttemptResult, resubmits: number) => {
    playback.retries.delete("adoption")

    if (result !== "failed") return

    if (resubmits >= maxAdoptionResubmits) {
      const message = `instrument adoption failed after ${maxAdoptionResubmits} resubmits; the edit applies on the next successful publication. Last refusal: ${playback.adoptionRefusal ?? "unknown"}`
      console.error(`[portable-playback] defect: ${message}`)
      input.reportFault?.(editNotAppliedText, { retainPlayback: true })
      void disposeAdoptionCache(playback.active)

      return
    }

    console.warn(`[portable-playback] instrument adoption failed; resubmit ${resubmits + 1} of ${maxAdoptionResubmits} at a later block boundary`)
    playback.retries.set("adoption", { resubmits, wait: retryWaitReports(resubmits), run: resubmitAdoption })
  }

const adoptSchedule = async (loop: AdoptionLoop): Promise<PortableAdoptionResult> => {
    const result = await adoptQueued(loop)
    settleAdoption(result, 0)

    return result === "unsupported" ? "failed" : result
  }

const resubmitAdoption = async (resubmits: number) => {
    const result = await adoptQueued(playback.latestLoop)
    settleAdoption(result, resubmits + 1)

    if (result !== "failed" && result !== "unsupported") input.onAdoptionResubmitted?.(result)
  }

  return { refreshSchedule, adoptSchedule }
}
