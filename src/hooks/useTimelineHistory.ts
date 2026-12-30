import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js'

import type { convexApi, convexClient } from '~/lib/convex'
import { loadLocalHistory, saveLocalHistory } from '~/lib/local-history'
import { isLocalId } from '@daw-browser/shared'
import type { PlaybackAcceptanceObserver } from '~/lib/desktop/acceptance-observer'
import { registerPendingLocalProjectWriteFlusher } from '~/lib/local-project-pending-writes'
import {
  buildOptimisticGrantScopeKey,
  readOptimisticGrantScope,
  type OptimisticGrantScope,
} from '~/lib/optimistic-grant-scope'
import { loadHistory, saveHistory, type LocalMixPatch } from '~/lib/timeline-storage'
import { createUndoManager, type UndoManager } from '~/lib/undo/manager'
import type { BeginStep, HistoryEntry, PersistedHistory, TrackEdit } from '~/lib/undo/types'
import { execRedo, execUndo } from '~/lib/undo/exec'
import { undoFailureReason } from '~/lib/undo/failure-reason'
import { RECORDING_TARGET_LOCKED_BADGE, type RecordingTargetLock } from '~/lib/track-recording-target'
import { createProjectControlClient } from '~/lib/project-control-client'
import {
  applyTrackMixStateInHistoryModel,
  applyTrackPanInHistoryModel,
  applyTrackPatchInHistoryModel,
  applySendInHistoryModel,
  applyTrackRoutingInHistoryModel,
  applyTrackVolumeInHistoryModel,
  cloneHistoryTracks,
  commitClipAudioWarpInHistoryModel,
  commitClipFadesInHistoryModel,
  commitClipMidiInHistoryModel,
  commitClipMovesInHistoryModel,
  commitClipTimingInHistoryModel,
  insertClipIntoHistoryModel,
  insertTrackIntoHistoryModel,
  removeClipsFromHistoryModel,
  removeTrackFromHistoryModel,
} from '~/lib/undo/history-model'
import type { Track } from '@daw-browser/timeline-core/types'
import {
  attachClipDeletionRecoveriesToHistory,
  flushPendingSharedOutboxHistoryUpdates,
  registerSharedOutboxHistoryHandler,
} from '~/lib/shared-outbox-history'

export type TimelineHistoryActions = Parameters<typeof execUndo>[1]['actions']

type UseTimelineHistoryOptions = {
  acceptance?: PlaybackAcceptanceObserver
  projectId: Accessor<string>
  userId: Accessor<string>
  // The project tempo: stamps a cloud entry no writer stamped, and is what replay converts a stamped entry to.
  bpm?: Accessor<number>
  getTracks: () => Track[]
  convexClient: typeof convexClient
  convexApi: typeof convexApi
  replayInstanceEffectParams?: Parameters<typeof execUndo>[1]['replayInstanceEffectParams']
  reserveInstanceEffectEdit?: Parameters<typeof execUndo>[1]['reserveInstanceEffectEdit']
  releaseInstanceEffectEdit?: Parameters<typeof execUndo>[1]['releaseInstanceEffectEdit']
  ensureClipBuffer?: (clipId: string, sampleUrl?: string) => Promise<void>
  grantTrackWrite: (trackId: Track['id'] | null | undefined, scope?: OptimisticGrantScope | null) => void
  grantClipWrite: (clipId: string | null | undefined, scope?: OptimisticGrantScope | null) => void
  persistLocalMix: (projectId: string, trackId: Track['id'], patch: LocalMixPatch) => void
  getActions: () => TimelineHistoryActions
  recordingTargetLock?: RecordingTargetLock
  notify?: (title: string, message: string) => void
  // A short, non-blocking message for a replay that finished but left something as is.
  notice?: (message: string) => void
  // The replay of each direction; the product uses exec.ts.
  replay?: { undo: typeof execUndo; redo: typeof execRedo }
  // Undo and redo of a mapping edit change the project's mappings; the Mapping Browser reads them again.
  onMidiMappingsChanged?: () => void
  // Undo and redo of a VST3 insert or delete change the plug-ins the native graph plays.
  onExternalDevicesChanged?: () => void
}

export type { TrackEdit }

// An action that saves before it pushes its history step must hold undo back until it has.
export const tracked = <Args extends unknown[], Result>(trackEdit: TrackEdit, run: (...args: Args) => Promise<Result>) => (
  (...args: Args) => trackEdit(run(...args))
)

type UseTimelineHistoryReturn = {
  pushHistory: (entry: HistoryEntry, mergeKey?: string, mergeWindowMs?: number) => void
  beginStep: BeginStep
  // Applies an entry that nothing has done yet, as a redo would, and pushes it when it applied. Resolves whether it did.
  // `prepare` runs in this call's place in the history queue, so an Undo pressed meanwhile takes back this entry.
  applyNewEntry: (prepare: () => Promise<HistoryEntry | undefined>) => Promise<boolean>
  // Registers an edit whose history entry is pushed once it has saved: Undo and Redo wait for it, however it ends.
  trackEdit: TrackEdit
  handleUndo: () => Promise<void>
  handleRedo: () => Promise<void>
  canUndo: Accessor<boolean>
  canRedo: Accessor<boolean>
}

type HistoryScopeContext = {
  manager: UndoManager
  // Saves whose step is not in history yet. Per project: the timeline stays mounted when another project opens.
  pendingEdits: Set<Promise<unknown>>
  tracks: Track[]
  pendingRun: Promise<void>
  pendingLocalHistorySave: Promise<void>
  unregisterLocalHistoryFlusher?: () => void
  hydratedFromLocalDb?: boolean
  pendingLocalHistoryState?: PersistedHistory
}

// A duplicated track brings its VST3 plug-ins in one section, so a section counts when any step of it does.
const changesExternalDevices = (entry: HistoryEntry): boolean => (
  entry.type === 'external-device-change' || (entry.type === 'section-edit' && entry.data.entries.some(changesExternalDevices))
)

const mergeLocalHistoryState = (
  persisted: PersistedHistory,
  pending: PersistedHistory,
): PersistedHistory => {
  const seen = new Set(persisted.undo.map((entry) => JSON.stringify(entry)))

  const pendingUndo = pending.undo.filter((entry) => {
    const key = JSON.stringify(entry)

    if (seen.has(key)) return false
    seen.add(key)

    return true
  })

  return {
    undo: [...persisted.undo, ...pendingUndo].slice(-50),
    redo: pending.redo,
  }
}

// The mount that opened each project last. The stored history is its own from then on: a save that an earlier mount left
// running can still finish, and that mount knows nothing of the steps made since.
const historyOwners = new Map<string, symbol>()

export function useTimelineHistory(
  options: UseTimelineHistoryOptions,
): UseTimelineHistoryReturn {
  const mount = Symbol('timeline history')
  const scopeContexts = new Map<string, HistoryScopeContext>()
  const [historyCanUndo, setHistoryCanUndo] = createSignal(false)
  const [canRedo, setCanRedo] = createSignal(false)

  const publishAvailability = (manager?: UndoManager, pendingEdits?: ReadonlySet<unknown>) => {
    setHistoryCanUndo((manager?.canUndo() ?? false) || (pendingEdits?.size ?? 0) > 0)
    setCanRedo(manager?.canRedo() ?? false)
  }

  const readScope = (projectId: string) => readOptimisticGrantScope({
    projectId,
    userId: isLocalId('project', projectId) ? 'local' : options.userId(),
  })

  const readCurrentScope = () => readScope(options.projectId())

  const readCurrentScopeKey = () => {
    const scope = readCurrentScope()

    return scope ? buildOptimisticGrantScopeKey(scope) : null
  }

  const saveLocalHistoryInOrder = (context: HistoryScopeContext, projectId: string, state: PersistedHistory) => {
    context.pendingLocalHistorySave = context.pendingLocalHistorySave
      .catch(() => undefined)
      .then(() => saveLocalHistory(projectId, state))
    void context.pendingLocalHistorySave.catch(() => undefined)
  }

  const getScopeContext = (scope: OptimisticGrantScope) => {
    const scopeKey = buildOptimisticGrantScopeKey(scope)
    const existing = scopeContexts.get(scopeKey)

    if (existing) return existing

    const localProject = isLocalId('project', scope.projectId)
    historyOwners.set(scopeKey, mount)
    let hydrating = false
    const pendingEdits = new Set<Promise<unknown>>()

    const manager = createUndoManager({
      onChange: (state) => {
        if (scopeKey === readCurrentScopeKey()) publishAvailability(manager, pendingEdits)

        if (hydrating || historyOwners.get(scopeKey) !== mount) return

        if (localProject) {
          const context = scopeContexts.get(scopeKey)

          if (context && !context.hydratedFromLocalDb) {
            context.pendingLocalHistoryState = state

            return
          }

          if (!context) {
            void saveLocalHistory(scope.projectId, state)

            return
          }

          saveLocalHistoryInOrder(context, scope.projectId, state)

          return
        }

        saveHistory(scope, state)
      },
    })

    if (!localProject) {
      try {
        hydrating = true
        manager.hydrate(loadHistory(scope))
      } catch {}
    }

    hydrating = false

    const context: HistoryScopeContext = {
      manager,
      pendingEdits,
      tracks: [],
      pendingRun: Promise.resolve(),
      pendingLocalHistorySave: Promise.resolve(),
    }

    scopeContexts.set(scopeKey, context)

    if (localProject) {
      context.unregisterLocalHistoryFlusher = registerPendingLocalProjectWriteFlusher(
        'history',
        scope.projectId,
        () => context.pendingLocalHistorySave,
      )
      void loadLocalHistory(scope.projectId)
        .then((state) => {
          if (context.hydratedFromLocalDb) return
          const pendingState = context.pendingLocalHistoryState
          hydrating = true

          if (state && pendingState) {
            const merged = mergeLocalHistoryState(state, pendingState)
            manager.hydrate(merged)
            saveLocalHistoryInOrder(context, scope.projectId, merged)
          } else if (state) {
            manager.hydrate(state)
          } else if (pendingState) {
            manager.hydrate(pendingState)
            saveLocalHistoryInOrder(context, scope.projectId, pendingState)
          }

          context.pendingLocalHistoryState = undefined
          hydrating = false
          context.hydratedFromLocalDb = true
        })
        .catch(() => {
          const pendingState = context.pendingLocalHistoryState

          if (pendingState) saveLocalHistoryInOrder(context, scope.projectId, pendingState)
          context.pendingLocalHistoryState = undefined
          context.hydratedFromLocalDb = true
        })
    }

    return context
  }

  const runVisibleAction = (
    scopeKey: string,
    callback: () => void,
  ) => {
    if (readCurrentScopeKey() !== scopeKey) return
    callback()
  }

  // A writer that sent a basis stamps its entry with it; the tempo now is only the fallback for the rest, and it is
  // the open project's, so it says nothing about another one. A local project needs no stamp.
  const stamped = (entry: HistoryEntry): HistoryEntry => {
    const basisTempoBpm = isLocalId('project', entry.projectId)
      ? undefined
      : entry.basisTempoBpm ?? (entry.projectId === options.projectId() ? options.bpm?.() : undefined)

    return basisTempoBpm === entry.basisTempoBpm ? entry : { ...entry, basisTempoBpm }
  }

  const pushHistory = (entry: HistoryEntry, mergeKey?: string, mergeWindowMs?: number) => {
    // A save can finish after another project opened; its step still belongs to the project the entry names.
    const scope = readScope(entry.projectId)

    if (!scope) return
    getScopeContext(scope).manager.push(stamped(entry), mergeKey, mergeWindowMs)
    flushPendingSharedOutboxHistoryUpdates()
  }

  const beginStep: BeginStep = (projectId) => {
    const scope = readScope(projectId)
    const place = scope && getScopeContext(scope).manager.reservePlace()

    return {
      commit: (entries, basisTempoBpm) => {
        // A section cannot hold a section.
        const [first, ...rest] = entries.flatMap((entry) => entry.type === 'section-edit' ? entry.data.entries : [entry])

        if (!first) {
          place?.release()

          return
        }

        const entry: HistoryEntry = rest.length === 0 ? first : { type: 'section-edit', projectId, data: { entries: [first, ...rest] } }
        place?.fill(stamped(basisTempoBpm === undefined ? entry : { ...entry, basisTempoBpm }))
        flushPendingSharedOutboxHistoryUpdates()
      },
      cancel: () => place?.release(),
    }
  }

  const trackEdit: TrackEdit = (edit) => {
    const scope = readCurrentScope()

    if (!scope) return edit
    const { manager, pendingEdits } = getScopeContext(scope)
    const scopeKey = buildOptimisticGrantScopeKey(scope)

    const publish = () => {
      if (scopeKey === readCurrentScopeKey()) publishAvailability(manager, pendingEdits)
    }

    pendingEdits.add(edit)
    publish()
    void edit.finally(() => {
      pendingEdits.delete(edit)
      publish()
    }).catch(() => undefined)

    return edit
  }

  const unregisterSharedOutboxHistory = registerSharedOutboxHistoryHandler((update) => {
    if (update.kind === 'entry') {
      if (update.entry.projectId !== options.projectId()) return false
      pushHistory(update.entry)

      return true
    }

    if (update.projectId !== options.projectId()) return false
    const scope = readCurrentScope()

    if (!scope || scope.projectId !== update.projectId || scope.userId !== update.userId) return false

    return getScopeContext(scope).manager.mutate((history) => (
      attachClipDeletionRecoveriesToHistory(
        history,
        update.operationId,
        update.recoveryIdsBySourceClipId,
      )
    ))
  })

  onCleanup(unregisterSharedOutboxHistory)

  // `prepare` builds a new entry that is applied and then pushed, instead of one taken from the stacks. Resolves whether it applied.
  const runHistoryAction = (
    mode: 'undo' | 'redo',
    executor: typeof execUndo | typeof execRedo,
    prepare?: () => Promise<HistoryEntry | undefined>,
  ): Promise<boolean> => {
    const scope = readCurrentScope()

    if (!scope) return Promise.resolve(false)
    const context = getScopeContext(scope)
    const scopeKey = buildOptimisticGrantScopeKey(scope)
    options.acceptance?.ui(mode === 'undo' ? 'ui-undo' : 'ui-redo', () => scopeKey)
    // Only the edits under way at the press: one started afterwards is not what the user asked to take back. A save that
    // an edit starts while finishing is covered because that edit awaits it.
    const pressedDuring = [...context.pendingEdits]

    const run = async () => {
      await Promise.allSettled(pressedDuring)
      const manager = context.manager
      const fresh = await prepare?.()

      if (prepare && !fresh) return false

      if (!fresh && mode === 'undo' && !manager.canUndo()) return false

      if (!fresh && mode === 'redo' && !manager.canRedo()) return false

      const entry = fresh ?? (mode === 'undo' ? manager.reserveUndo() : manager.reserveRedo())

      if (!entry) return false

      const restoreReserved = () => {
        if (fresh) return

        if (mode === 'undo') manager.restoreUndo(entry)
        else manager.restoreRedo(entry)
      }

      try {
        const refusal = options.recordingTargetLock?.refuseHistory(entry, mode)

        if (refusal) {
          restoreReserved()
          options.notify?.(RECORDING_TARGET_LOCKED_BADGE, refusal)

          return false
        }

        const initializeDeleteOperationId = (candidate: HistoryEntry): boolean => {
          if (candidate.type === 'section-edit') {
            return candidate.data.entries.reduce(
              (changed, child) => initializeDeleteOperationId(child) || changed,
              false,
            )
          }

          if (candidate.type === 'control-range-delete') {
            if (mode === 'undo' && !candidate.data.restoreOperationId) {
              candidate.data.restoreOperationId = crypto.randomUUID()

              return true
            }

            if (mode === 'redo' && !candidate.data.deleteOperationId) {
              candidate.data.deleteOperationId = crypto.randomUUID()

              return true
            }

            return false
          }

          if (isLocalId('project', scope.projectId)) return false

          if (mode === 'undo' && candidate.type === 'clip-create' && !candidate.data.clip.deleteOperationId) {
            candidate.data.clip.deleteOperationId = crypto.randomUUID()

            return true
          }

          if (mode === 'redo' && candidate.type === 'clip-delete' && !candidate.data.deleteOperationId) {
            candidate.data.deleteOperationId = crypto.randomUUID()

            return true
          }

          return false
        }

        manager.mutate(() => initializeDeleteOperationId(entry))

        const sourceActions = options.getActions()
        const workingTracks = cloneHistoryTracks(context.tracks)

        const actions: TimelineHistoryActions = {
          insertLocalTrack: (track, index) => {
            insertTrackIntoHistoryModel(workingTracks, track, index)
            runVisibleAction(scopeKey, () => sourceActions.insertLocalTrack(track, index))
          },
          removeLocalTrack: (trackId) => {
            removeTrackFromHistoryModel(workingTracks, trackId)
            runVisibleAction(scopeKey, () => sourceActions.removeLocalTrack(trackId))
          },
          insertLocalClip: (trackId, clip) => {
            insertClipIntoHistoryModel(workingTracks, trackId, clip)
            runVisibleAction(scopeKey, () => sourceActions.insertLocalClip(trackId, clip))
          },
          replaceLocalClip: (trackId, clip) => {
            insertClipIntoHistoryModel(workingTracks, trackId, clip)
            runVisibleAction(scopeKey, () => sourceActions.replaceLocalClip(trackId, clip))
          },
          removeLocalClips: (clipIds) => {
            removeClipsFromHistoryModel(workingTracks, clipIds)
            runVisibleAction(scopeKey, () => sourceActions.removeLocalClips(clipIds))
          },
          commitClipMoves: (moves) => {
            commitClipMovesInHistoryModel(workingTracks, moves)
            runVisibleAction(scopeKey, () => sourceActions.commitClipMoves(moves))
          },
          commitClipTiming: (clipId, patch) => {
            commitClipTimingInHistoryModel(workingTracks, clipId, patch)
            runVisibleAction(scopeKey, () => sourceActions.commitClipTiming(clipId, patch))
          },
          commitClipAudioWarp: (clipId, audioWarp) => {
            commitClipAudioWarpInHistoryModel(workingTracks, clipId, audioWarp)
            runVisibleAction(scopeKey, () => sourceActions.commitClipAudioWarp(clipId, audioWarp))
          },
          commitClipFades: (clipId, fades) => {
            commitClipFadesInHistoryModel(workingTracks, clipId, fades)
            runVisibleAction(scopeKey, () => sourceActions.commitClipFades(clipId, fades))
          },
          commitClipMidi: (clipId, midi) => {
            commitClipMidiInHistoryModel(workingTracks, clipId, midi)
            runVisibleAction(scopeKey, () => sourceActions.commitClipMidi(clipId, midi))
          },
          rescheduleChangedClips: (clipIds) => {
            runVisibleAction(scopeKey, () => sourceActions.rescheduleChangedClips(clipIds))
          },
          pauseTimelineFollow: () => {
            runVisibleAction(scopeKey, () => sourceActions.pauseTimelineFollow?.())
          },
          refreshLocalTimeline: () => (
            readCurrentScopeKey() === scopeKey
              ? sourceActions.refreshLocalTimeline?.() ?? Promise.resolve()
              : Promise.resolve()
          ),
          cancelTrackVolumeWrite: (trackId) => {
            runVisibleAction(scopeKey, () => sourceActions.cancelTrackVolumeWrite(trackId))
          },
          cancelTrackPanWrite: (trackId) => {
            runVisibleAction(scopeKey, () => sourceActions.cancelTrackPanWrite?.(trackId))
          },
          cancelTrackRoutingWrite: (trackId, sendTargetId) => {
            runVisibleAction(scopeKey, () => sourceActions.cancelTrackRoutingWrite(trackId, sendTargetId))
          },
          cancelTrackMixWrite: (trackId) => {
            runVisibleAction(scopeKey, () => sourceActions.cancelTrackMixWrite(trackId))
          },
          applyTrackVolume: (trackId, volume, scopeValue) => {
            applyTrackVolumeInHistoryModel(workingTracks, trackId, volume)
            runVisibleAction(scopeKey, () => sourceActions.applyTrackVolume(trackId, volume, scopeValue))
          },
          applyTrackPan: (trackId, pan, scopeValue) => {
            applyTrackPanInHistoryModel(workingTracks, trackId, pan)
            runVisibleAction(scopeKey, () => sourceActions.applyTrackPan?.(trackId, pan, scopeValue))
          },
          applyTrackMixState: (trackId, patch, scopeValue) => {
            applyTrackMixStateInHistoryModel(workingTracks, trackId, patch)
            runVisibleAction(scopeKey, () => sourceActions.applyTrackMixState(trackId, patch, scopeValue))
          },
          applyTrackRouting: (trackId, routing) => {
            applyTrackRoutingInHistoryModel(workingTracks, trackId, routing)
            runVisibleAction(scopeKey, () => sourceActions.applyTrackRouting(trackId, routing))
          },
          applyTrackSend: (trackId, send) => {
            applySendInHistoryModel(workingTracks, trackId, send)
            runVisibleAction(scopeKey, () => sourceActions.applyTrackSend?.(trackId, send))
          },
          applyTrackPatch: (trackId, patch) => {
            applyTrackPatchInHistoryModel(workingTracks, trackId, patch)
            runVisibleAction(scopeKey, () => sourceActions.applyTrackPatch(trackId, patch))
          },
          applyAutomationEnvelope: (envelope, targetKey) => {
            runVisibleAction(scopeKey, () => sourceActions.applyAutomationEnvelope(envelope, targetKey))
          },
          applyProjectTempo: (change) => (
            readCurrentScopeKey() === scopeKey ? sourceActions.applyProjectTempo?.(change) : undefined
          ),
        }

        const outcome = await executor(entry, {
          convexClient: options.convexClient,
          convexApi: options.convexApi,
          getTracks: () => workingTracks,
          getHistoryEntries: () => {
            const currentSnapshot = manager.snapshot()

            return [...currentSnapshot.undo, ...currentSnapshot.redo]
          },
          projectId: scope.projectId,
          userId: scope.userId,
          persistLocalMix: options.persistLocalMix,
          getBpm: options.bpm,
          isCurrentScope: () => readCurrentScopeKey() === scopeKey,
          replayInstanceEffectParams: options.replayInstanceEffectParams,
          reserveInstanceEffectEdit: options.reserveInstanceEffectEdit,
          releaseInstanceEffectEdit: options.releaseInstanceEffectEdit,
          ensureClipBuffer: options.ensureClipBuffer,
          grantTrackWrite: options.grantTrackWrite,
          grantClipWrite: options.grantClipWrite,
          persistHistory: () => { manager.mutate(() => true) },
          refuseStep: (child) => options.recordingTargetLock?.refuseHistory(child, mode),
          controlClient: createProjectControlClient({
            projectId: scope.projectId,
            userId: scope.userId,
            convexClient: options.convexClient,
            convexApi: options.convexApi,
          }),
          actions,
        })

        context.tracks = workingTracks

        if (entry.type === 'midi-mapping-change') options.onMidiMappingsChanged?.()

        if (changesExternalDevices(entry)) options.onExternalDevicesChanged?.()

        if (fresh) {
          pushHistory(entry)

          return true
        }

        if (!outcome.applied) {
          manager.dropReserved(entry)
          options.notice?.(`Nothing of yours left to ${mode}: someone else changed everything in this step.`)

          return false
        }

        if (mode === 'undo') manager.completeUndo(entry)
        else manager.completeRedo(entry)

        if (outcome.skipped.length > 0) {
          options.notice?.(`${mode === 'undo' ? 'Undone' : 'Redone'}. Left as is because someone else changed it: ${outcome.skipped.join(', ')}.`)
        }

        return true
      } catch (error) {
        restoreReserved()
        console.error(`[Timeline] ${fresh ? 'apply' : mode} failed`, error)
        options.notify?.(fresh ? 'Not applied' : mode === 'undo' ? 'Undo failed' : 'Redo failed', undoFailureReason(error, mode))

        return false
      }
    }

    const nextRun = context.pendingRun
      .catch(() => {})
      .then(run)

    context.pendingRun = nextRun.then(() => undefined)

    return nextRun
  }

  const handleUndo = () => runHistoryAction('undo', options.replay?.undo ?? execUndo).then(() => undefined)

  const handleRedo = () => runHistoryAction('redo', options.replay?.redo ?? execRedo).then(() => undefined)

  const applyNewEntry = (prepare: () => Promise<HistoryEntry | undefined>) => runHistoryAction('redo', options.replay?.redo ?? execRedo, prepare)

  createEffect(
    () => {
      const scope = readCurrentScope()
      const tracks = options.getTracks()

      return { scope, tracks }
    },
    ({ scope, tracks }) => {
      if (!scope) {
        publishAvailability()

        return
      }

      const context = getScopeContext(scope)
      // Tracks are replaced, never changed in place; a replay clones the ones it works on.
      context.tracks = tracks
      publishAvailability(context.manager, context.pendingEdits)
    },
  )

  onCleanup(() => {
    for (const context of scopeContexts.values()) {
      context.unregisterLocalHistoryFlusher?.()
    }
  })

  return {
    pushHistory,
    beginStep,
    applyNewEntry,
    trackEdit,
    handleUndo,
    handleRedo,
    canUndo: historyCanUndo,
    canRedo,
  }
}
