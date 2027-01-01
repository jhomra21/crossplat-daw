import { createPreparedStretchArtifactRepository } from "@daw-browser/audio-engine/prepared-stretch-store"
import { arrangementFrame, arrangementFrameAt, createPlaybackState, type PortableBrowserPlaybackControllerInput } from "~/lib/portable-playback-state"
import { createSessionLifecycle } from "~/lib/portable-playback-session"
import { createPlaybackSeek } from "~/lib/portable-playback-seek"
import { createPlaybackStart } from "~/lib/portable-playback-start"
import { createPlaybackSchedule } from "~/lib/portable-playback-schedule"
import { createPlaybackRecording } from "~/lib/portable-playback-recording"
import { createPlaybackLive } from "~/lib/portable-playback-live"
import { createPlaybackDeviceTap } from "~/lib/portable-playback-device-tap"
import { createPlaybackMeters } from "~/lib/portable-playback-meters"
import { createPlaybackSpectrum } from "~/lib/portable-playback-spectrum"
import { heardFrame, heardPath, type PlayheadPath } from "~/lib/heard-position"
import { createPositionEvents } from "~/lib/playback-position-events"

export type { PortableAdoptionResult, PortableLiveNoteHandle, PortableRecordingDiagnostics } from "~/lib/portable-playback-state"

/**
 * Activates the browser portable renderer only after its immutable payload,
 * worklet, graph, assets, source schedule, and running transport are all
 * acknowledged. A fault after activation disconnects the portable node.
 */
export const createPortableBrowserPlaybackController = (input: PortableBrowserPlaybackControllerInput) => {
  const playback = createPlaybackState()
  const stretchRepository = input.createPreparedStretchRepository?.() ?? createPreparedStretchArtifactRepository()
  const deviceTap = createPlaybackDeviceTap(playback)
  const meters = createPlaybackMeters(() => playback.activeGraph)
  const spectrum = createPlaybackSpectrum(playback)
  const position = createPositionEvents()
  const shared = { input, playback, stretchRepository, deviceTap, meters, spectrum, position }
  const lifecycle = createSessionLifecycle(shared)
  const seeking = createPlaybackSeek(shared, lifecycle)
  const { refreshSchedule, adoptSchedule } = createPlaybackSchedule(shared, lifecycle)
  const starting = createPlaybackStart(shared, lifecycle, seeking, refreshSchedule)
  const { dispose, destroy } = lifecycle
  const { seek } = seeking
  const { start, pause, ensurePrepared, rebuildPrepared } = starting
  const { startRecording, stopRecording, cancelRecording } = createPlaybackRecording(shared, lifecycle)

  const {
    prepareLiveNotes, startLiveNote, releaseLiveNote, cancelLiveNote, sendLiveExpression,
    rememberInstrumentParameters, liveProcessorControl, reenableProcessorAutomation,
  } = createPlaybackLive(shared, starting)

  return {
    start,
    pause,
    prepareLiveNotes,
    startLiveNote,
    releaseLiveNote,
    cancelLiveNote,
    sendLiveExpression,
    dispose,
    destroy,
    startRecording,
    stopRecording,
    cancelRecording,
    subscribeDeviceChainLevels: deviceTap.subscribeChain,
    subscribeInstrumentActivity: deviceTap.subscribeActivity,
    subscribeTrackLevels: meters.subscribeTracks,
    subscribeMasterLevels: meters.subscribeMaster,
    subscribeSpectrum: spectrum.subscribe,
    subscribePosition: position.subscribe,
    isActive: () => playback.playing,
    isPrepared: () => playback.active !== undefined,
    preparedInstrumentIdentity: (targetId: string) => {
      if (!playback.active || !playback.activeGraph) return undefined
      const instrument = playback.activeSnapshot?.mixer.fx.trackFx?.[targetId]?.instrument

      return instrument ? { kind: instrument.kind, instanceId: instrument.instanceId } : null
    },
    preparedInstrument: (targetId: string) => playback.activeSnapshot?.mixer.fx.trackFx?.[targetId]?.instrument,
    rememberInstrumentParameters,
    isPreparing: () => playback.pendingStart !== undefined,
    pendingPreparation: () => playback.pendingStart,
    liveProcessorControl,
    reenableProcessorAutomation,
    isRecording: () => playback.recording !== undefined,
    ensurePrepared,
    rebuildPrepared,
    refreshSchedule,
    adoptSchedule,
    seek,
    currentPositionSec: () => {
      const context = input.getAudioContext()

      return playback.pendingSeekSec ?? (context
        ? arrangementFrame(playback) / context.sampleRate
        : undefined)
    },
    // What leaves the output device now: the engine reads the song ahead of it by the effects' delay and the device's.
    // Undefined until the running transport has reported once.
    heardPositionSec: () => {
      const context = input.getAudioContext()

      if (!context || !playback.heard || playback.pendingSeekSec !== undefined) return undefined

      return arrangementFrameAt(playback.positionSegments, heardFrame(playback.heard, context, performance.now())) / context.sampleRate
    },
    // The same position for the moments to come, as long as nothing changes.
    heardPath: (previous: PlayheadPath) => {
      const context = input.getAudioContext()

      if (!context || !playback.heard || playback.pendingSeekSec !== undefined) return undefined

      return heardPath(previous, { anchor: playback.heard, segments: playback.positionSegments, clock: context, nowMs: performance.now() })
    },
  }
}
