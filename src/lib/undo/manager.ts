import { mergeHistoryEntries } from './history-entry-format'
import type { HistoryEntry, MergeKey, PersistedHistory } from './types'

import { isJsonObject, type JsonValue } from '@daw-browser/shared'
import { serializeJsonValue } from '~/lib/json'

export type UndoManager = ReturnType<typeof createUndoManager>

const sameHistoryEntry = (left: JsonValue, right: JsonValue): boolean => {
  if (Object.is(left, right)) return true

  if (!isJsonObject(left) || !isJsonObject(right)) return false

  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length
      && left.every((value, index) => sameHistoryEntry(value, right[index]))
  }

  const leftEntries = Object.entries(left)
  const rightEntries = new Map(Object.entries(right))

  return leftEntries.length === rightEntries.size
    && leftEntries.every(([key, value]) => {
      const rightValue = rightEntries.get(key)

      return rightValue !== undefined && sameHistoryEntry(value, rightValue)
    })
}

// A slot without an entry is a place reserved for a step that is still being saved.
type Slot = { entry?: HistoryEntry }

const entriesOf = (slots: Slot[]) => slots.flatMap((slot) => slot.entry ? [slot.entry] : [])

// Swaps in stored entries while the slot under replay and the reserved places stay the same objects. Stored steps are
// older than any place, so a place keeps its distance from the end.
const replaceEntries = (slots: Slot[], entries: HistoryEntry[], replayed: Slot | undefined): Slot[] => {
  const next: Slot[] = entries.map((entry) => ({ entry }))

  if (replayed?.entry) {
    const key = serializeJsonValue(replayed.entry)
    const same = (slot: Slot) => slot.entry !== undefined && sameHistoryEntry(serializeJsonValue(slot.entry), key)
    const later = slots.slice(slots.indexOf(replayed) + 1).filter(same).length
    const index = next.flatMap((slot, position) => same(slot) ? [position] : []).at(-1 - later)

    if (index !== undefined) next[index] = replayed
  }

  slots.toReversed().forEach((slot, distance) => {
    if (!slot.entry) next.splice(Math.max(0, next.length - distance), 0, slot)
  })

  return next
}

export function createUndoManager(options: { max?: number; onChange?: (state: PersistedHistory) => void }) {
  const max = options.max ?? 50
  let undo: Slot[] = []
  let redo: Slot[] = []
  // Counts the new edits, which are what makes a replay under way give up its claim on the redo stack.
  let generation = 0
  let reservedUndo: { slot: Slot; generation: number } | undefined
  let reservedRedo: { slot: Slot; place: Slot; generation: number } | undefined
  let lastMerged: { key: MergeKey; ts: number } | null = null

  const snapshot = (): PersistedHistory => ({ undo: entriesOf(undo), redo: entriesOf(redo) })

  const notify = () => options.onChange?.(snapshot())

  const isUndoable = (slot: Slot) => slot.entry !== undefined && slot !== reservedUndo?.slot
  const isRedoable = (slot: Slot) => slot !== reservedRedo?.slot

  const dropOldest = () => {
    if (undo.filter(isUndoable).length <= max) return
    const oldest = undo.find(isUndoable)
    undo = undo.filter((slot) => slot !== oldest)
  }

  const recordEdit = () => {
    dropOldest()
    redo = redo.filter((slot) => !isRedoable(slot))
    generation += 1
    notify()
  }

  const push = (entry: HistoryEntry, mergeKey?: MergeKey, mergeWindowMs = 500) => {
    const now = Date.now()
    const last = undo.at(-1)

    const merged = mergeKey && last?.entry && lastMerged?.key === mergeKey
      && (now - lastMerged.ts) <= mergeWindowMs && last.entry.type === entry.type
      ? mergeHistoryEntries(last.entry, entry)
      : undefined

    if (last && merged) last.entry = merged
    else undo.push({ entry })

    lastMerged = mergeKey ? { key: mergeKey, ts: now } : null
    recordEdit()
  }

  // Holds the position of a step that is still being saved: edits made meanwhile go above it.
  const reservePlace = () => {
    const place: Slot = {}
    undo.push(place)

    return {
      fill: (entry: HistoryEntry) => {
        if (place.entry || !undo.includes(place)) return
        place.entry = entry

        if (undo.at(-1) === place) lastMerged = null
        recordEdit()
      },
      release: () => {
        if (!place.entry) undo = undo.filter((slot) => slot !== place)
      },
    }
  }

  const canUndo = () => undo.some(isUndoable)
  const canRedo = () => redo.some(isRedoable)

  const reserveUndo = () => {
    const slot = reservedUndo ? undefined : undo.findLast(isUndoable)

    if (!slot) return undefined
    reservedUndo = { slot, generation }
    lastMerged = null
    notify()

    return slot.entry
  }

  const reserveRedo = () => {
    const slot = reservedRedo ? undefined : redo.at(-1)

    if (!slot) return undefined
    const place: Slot = {}
    undo.push(place)
    reservedRedo = { slot, place, generation }
    lastMerged = null
    notify()

    return slot.entry
  }

  const endUndo = (entry: HistoryEntry, end: (reservation: { slot: Slot; generation: number }) => void) => {
    if (!reservedUndo || reservedUndo.slot.entry !== entry) return false
    const reservation = reservedUndo
    reservedUndo = undefined
    end(reservation)
    lastMerged = null
    notify()

    return true
  }

  const endRedo = (entry: HistoryEntry, end: (reservation: { slot: Slot; place: Slot; generation: number }) => void) => {
    if (!reservedRedo || reservedRedo.slot.entry !== entry) return false
    const reservation = reservedRedo
    reservedRedo = undefined
    end(reservation)
    lastMerged = null
    notify()

    return true
  }

  const completeUndo = (entry: HistoryEntry) => endUndo(entry, (reservation) => {
    undo = undo.filter((slot) => slot !== reservation.slot)

    if (reservation.generation === generation) redo = [...redo, reservation.slot].slice(-max)
  })

  const completeRedo = (entry: HistoryEntry) => endRedo(entry, (reservation) => {
    redo = redo.filter((slot) => slot !== reservation.slot)
    reservation.place.entry = entry
    dropOldest()
  })

  const restoreUndo = (entry: HistoryEntry) => endUndo(entry, () => {})

  const restoreRedo = (entry: HistoryEntry) => endRedo(entry, (reservation) => {
    undo = undo.filter((slot) => slot !== reservation.place)

    if (reservation.generation !== generation) redo = redo.filter((slot) => slot !== reservation.slot)
  })

  // Gives up a reserved entry from both stacks: a replay found nothing of it left to apply, so neither direction can.
  const dropReserved = (entry: HistoryEntry) => endUndo(entry, (reservation) => {
    undo = undo.filter((slot) => slot !== reservation.slot)
  }) || endRedo(entry, (reservation) => {
    undo = undo.filter((slot) => slot !== reservation.place)
    redo = redo.filter((slot) => slot !== reservation.slot)
  })

  const mutate = (mutator: (state: PersistedHistory) => boolean) => {
    if (!mutator(snapshot())) return false
    notify()

    return true
  }

  const clear = () => {
    undo = []
    redo = []
    generation += 1
    reservedUndo = undefined
    reservedRedo = undefined
    lastMerged = null
    notify()
  }

  const hydrate = (state?: PersistedHistory) => {
    if (!state) return
    undo = replaceEntries(undo, state.undo, reservedUndo?.slot)
    redo = replaceEntries(redo, state.redo, reservedRedo?.slot)
    lastMerged = null
    notify()
  }

  return {
    push,
    reservePlace,
    canUndo,
    canRedo,
    reserveUndo,
    reserveRedo,
    completeUndo,
    completeRedo,
    restoreUndo,
    restoreRedo,
    dropReserved,
    mutate,
    clear,
    snapshot,
    hydrate,
  }
}
