import { createEffect, createSignal, onCleanup } from 'solid-js'

import { isLocalId, type NormalizedLegacyMidiClip, bestEffort } from '@daw-browser/shared'
import type { Clip } from '@daw-browser/timeline-core/types'
import { createMidiEditorPersistence, type MidiEditorPersistenceError } from '~/lib/midi/editor-persistence'
import type { MidiEditorOperation } from '~/lib/midi/midi-editor-operations'
import { z } from 'zod'
import type { TrackEdit } from '~/hooks/useTimelineHistory'

type MidiClipData = NonNullable<Clip['midi']>

type MidiEditorPersistenceOptions = {
  clipId: () => string
  projectId: () => string | undefined
  userId: () => string | undefined
  canWrite: () => boolean
  onLocalMidiSaved?: (clipId: string, midi: MidiClipData) => void
  onCannotPersist?: () => void
  trackEdit?: TrackEdit
}

const midiEditorPersistenceErrorSchema = z.object({
  error: z.instanceof(Error),
  retryable: z.boolean(),
  operationIds: z.array(z.string()).optional(),
})

export const canPersistMidiEditor = (
  projectId: string | undefined,
  userId: string | undefined,
  canWrite: boolean,
) => Boolean(canWrite && projectId && (isLocalId('project', projectId) || userId))

export function useMidiEditorPersistence(options: MidiEditorPersistenceOptions) {
  let saveTimer: number | null = null
  let saveQueued = false
  let adapter: ReturnType<typeof createMidiEditorPersistence> | undefined
  // The note edit is in history as soon as it is made, so Undo waits for the save still to come.
  let settleUnsaved: (() => void) | undefined
  const [error, setError] = createSignal<MidiEditorPersistenceError>()
  const [pendingVersion, setPendingVersion] = createSignal(0)

  const retainError = (cause: unknown) => {
    const persistenceError = midiEditorPersistenceErrorSchema.safeParse(cause)

    if (persistenceError.success) {
      setError(persistenceError.data)

      return
    }

    setError({
      error: cause instanceof Error ? cause : new Error('Unable to save MIDI changes.'),
      retryable: true,
    })
  }

  const canPersist = () => {
    return canPersistMidiEditor(options.projectId(), options.userId(), options.canWrite())
  }

  createEffect(
    () => {
      const projectId = options.projectId()

      return {
        projectId,
        clipId: options.clipId(),
        userId: projectId && !isLocalId('project', projectId) ? options.userId() : undefined,
      }
    },
    ({ projectId, clipId, userId }) => {
      if (!projectId || (!isLocalId('project', projectId) && !userId)) {
        adapter?.dispose()
        adapter = undefined

        return
      }

      const current = createMidiEditorPersistence({
        projectId,
        clipId,
        onCommitted: (midi) => {
          setPendingVersion((version) => version + 1)

          // Also with the editor closed or on another clip by now: the timeline has no other way to these notes.
          if (isLocalId('project', projectId) && options.projectId() === projectId) options.onLocalMidiSaved?.(clipId, midi)
        },
        onError: retainError,
        onSettled: () => setPendingVersion((version) => version + 1),
      })

      adapter?.dispose()
      adapter = current

      return current.dispose
    },
  )

  const flush = async (): Promise<void> => {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }

    const settle = settleUnsaved
    settleUnsaved = undefined

    try {
      await adapter?.flush()

      if (!adapter?.error()) setError()
      setPendingVersion((version) => version + 1)
    } catch (reason) {
      retainError(reason)
      throw reason
    } finally {
      settle?.()
    }
  }

  const saveSoon = (operation: MidiEditorOperation) => {
    if (!canPersist() || !adapter) {
      options.onCannotPersist?.()

      return
    }

    adapter.enqueue(operation)

    if (!settleUnsaved) void options.trackEdit?.(new Promise<void>((resolve) => { settleUnsaved = resolve }))
    setError()
    setPendingVersion((version) => version + 1)

    // A local save runs beside the page and ends with it, so it starts at once: after the operations of this edit.
    if (isLocalId('project', options.projectId() ?? '')) {
      if (saveQueued) return
      saveQueued = true
      queueMicrotask(() => {
        saveQueued = false
        bestEffort(flush(), 'a failed save is reported through the persistence error signal')
      })

      return
    }

    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = window.setTimeout(() => {
      bestEffort(flush(), 'a failed save is reported through the persistence error signal')
    }, 200)
  }

  onCleanup(() => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = null
    bestEffort(flush(), 'a failed save is reported through the persistence error signal')
  })

  return {
    canPersist,
    saveSoon,
    flush,
    error,
    dismissError: () => {
      adapter?.dismissError()
      setError()
    },
    reconcile: (midi: NormalizedLegacyMidiClip) => adapter?.reconcile(midi),
    project: (midi: NormalizedLegacyMidiClip) => {
      pendingVersion()

      return adapter?.project(midi) ?? midi
    },
  }
}
