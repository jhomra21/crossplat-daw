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

// A slot without an entry is a place reserved for a step that is still being saved. A redo step carries when its undo was
// pressed; a stored one is older than everything here.
type Slot = { entry?: HistoryEntry; undoneAt?: number }

const entriesOf = (slots: Slot[]) => slots.flatMap((slot) => slot.entry ? [slot.entry] : [])

// Swaps in stored entries while the slot under replay and the reserved places stay the same objects. Stored steps are
// older than any place, so a place keeps its distance from the end.
const replaceEntries = (slots: Slot[], entries: HistoryEntry[], replayed: Slot | undefined): Slot[] => {
  const undoneAt = new Map(slots.map((slot) => [slot.entry, slot.undoneAt]))
  const next: Slot[] = entries.map((entry) => ({ entry, undoneAt: undoneAt.get(entry) }))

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
  // Counts the new edits, each from when it was made. One takes away the redo of every step undone before it.
  let edits = 0
  let lastRecorded = 0
  let reservedUndo: { slot: Slot; undoneAt: number } | undefined
  let reservedRedo: { slot: Slot; place: Slot } | undefined
  let lastMerged: { key: MergeKey; ts: number } | null = null

  const snapshot = (): PersistedHistory => ({ undo: entriesOf(undo), redo: entriesOf(redo) })

  const notify = () => options.onChange?.(snapshot())

  const nextEdit = () => {
    edits += 1

    return edits
  }

  const isUndoable = (slot: Slot) => slot.entry !== undefined && slot !== reservedUndo?.slot
  const isRedoable = (slot: Slot) => slot !== reservedRedo?.slot
  const isOutdated = (undoneAt = 0) => undoneAt < lastRecorded

  const dropOldest = () => {
    if (undo.filter(isUndoable).length <= max) return
    const oldest = undo.find(isUndoable)
    undo = undo.filter((slot) => slot !== oldest)
  }

  const recordEdit = (madeAt: number) => {
    dropOldest()
    lastRecorded = Math.max(lastRecorded, madeAt)
    redo = redo.filter((slot) => !isRedoable(slot) || !isOutdated(slot.undoneAt))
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
    recordEdit(nextEdit())
  }

  // Holds the position of a step that is still being saved: edits made meanwhile go above it.
  const reservePlace = () => {
    const place: Slot = {}
    const madeAt = nextEdit()
    undo.push(place)

    return {
      fill: (entry: HistoryEntry) => {
        if (place.entry || !undo.includes(place)) return
        place.entry = entry

        if (undo.at(-1) === place) lastMerged = null
        recordEdit(madeAt)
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
    reservedUndo = { slot, undoneAt: edits }
    lastMerged = null
    notify()

    return slot.entry
  }

  const reserveRedo = () => {
    const slot = reservedRedo ? undefined : redo.at(-1)

    if (!slot) return undefined
    const place: Slot = {}
    undo.push(place)
    reservedRedo = { slot, place }
    lastMerged = null
    notify()

    return slot.entry
  }

  const endUndo = (entry: HistoryEntry, end: (reservation: { slot: Slot; undoneAt: number }) => void) => {
    if (!reservedUndo || reservedUndo.slot.entry !== entry) return false
    const reservation = reservedUndo
    reservedUndo = undefined
    end(reservation)
    lastMerged = null
    notify()

    return true
  }

  const endRedo = (entry: HistoryEntry, end: (reservation: { slot: Slot; place: Slot }) => void) => {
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

    if (!isOutdated(reservation.undoneAt)) redo = [...redo, { entry, undoneAt: reservation.undoneAt }].slice(-max)
  })

  const completeRedo = (entry: HistoryEntry) => endRedo(entry, (reservation) => {
    redo = redo.filter((slot) => slot !== reservation.slot)
    reservation.place.entry = entry
    dropOldest()
  })

  const restoreUndo = (entry: HistoryEntry) => endUndo(entry, () => {})

  const restoreRedo = (entry: HistoryEntry) => endRedo(entry, (reservation) => {
    undo = undo.filter((slot) => slot !== reservation.place)

    if (isOutdated(reservation.slot.undoneAt)) redo = redo.filter((slot) => slot !== reservation.slot)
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
