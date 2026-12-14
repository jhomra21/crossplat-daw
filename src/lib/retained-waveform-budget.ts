import { dataBytes } from '@daw-browser/waveforms/arrangement-waveform'
import { setPerformanceBenchmarkGauge } from './performance-benchmark-telemetry'
import type { CroppedWaveformData } from './audio-waveform-layout'

export type RetainedWaveformBudgetStats = {
  readonly bytes: number
  readonly pinnedBytes: number
}

export type RetainedWaveformStore = {
  get: (key: string) => CroppedWaveformData | undefined
  set: (key: string, retained: CroppedWaveformData) => void
  // Replaces the pinned keys. Pinned entries are never evicted; keys that leave the set become the most recently used.
  pin: (keys: Iterable<string>) => void
  // Drops every entry and pin of the store, for a source change or an unmount.
  clear: () => void
}

type Entry = {
  readonly entries: Map<string, Entry>
  readonly key: string
  readonly retained: CroppedWaveformData
  readonly bytes: number
  pinned: boolean
}

// One byte budget shared by every clip's retained waveform data. It bounds the unpinned bytes, evicting the least recently used
// first; a pinned entry belongs to a mounted clip's current generation, so it stays and the total is at most budget + pinned.
export const createRetainedWaveformBudget = (options: {
  readonly maxBytes: number
  readonly onChange?: (stats: RetainedWaveformBudgetStats) => void
}) => {
  // Insertion order is recency order: the first entry is the least recently used.
  const recency = new Set<Entry>()
  let bytes = 0
  let pinnedBytes = 0

  const stats = (): RetainedWaveformBudgetStats => ({ bytes, pinnedBytes })

  const touch = (entry: Entry) => {
    recency.delete(entry)
    recency.add(entry)
  }

  const setPinned = (entry: Entry, pinned: boolean) => {
    if (entry.pinned === pinned) return
    entry.pinned = pinned
    pinnedBytes += pinned ? entry.bytes : -entry.bytes
  }

  const remove = (entry: Entry) => {
    if (entry.entries.get(entry.key) !== entry) return
    entry.entries.delete(entry.key)
    recency.delete(entry)
    bytes -= entry.bytes
    setPinned(entry, false)
  }

  const evict = () => {
    for (const entry of recency) {
      if (bytes - pinnedBytes <= options.maxBytes) return

      if (!entry.pinned) remove(entry)
    }
  }

  const settle = () => {
    evict()
    options.onChange?.(stats())
  }

  const createStore = (): RetainedWaveformStore => {
    const entries = new Map<string, Entry>()
    let pinnedKeys: ReadonlySet<string> = new Set()

    return {
      get: (key) => {
        const entry = entries.get(key)

        if (!entry) return undefined
        touch(entry)

        return entry.retained
      },
      set: (key, retained) => {
        const previous = entries.get(key)

        if (previous) remove(previous)
        const entry: Entry = { entries, key, retained, bytes: dataBytes(retained.data), pinned: false }

        entries.set(key, entry)
        recency.add(entry)
        bytes += entry.bytes
        setPinned(entry, pinnedKeys.has(key))
        settle()
      },
      pin: (keys) => {
        const next = new Set(keys)

        for (const key of pinnedKeys) {
          const entry = entries.get(key)

          if (entry && !next.has(key)) {
            setPinned(entry, false)
            touch(entry)
          }
        }

        for (const key of next) {
          const entry = entries.get(key)

          if (entry) setPinned(entry, true)
        }

        pinnedKeys = next
        settle()
      },
      clear: () => {
        for (const entry of entries.values()) remove(entry)
        pinnedKeys = new Set()
        settle()
      },
    }
  }

  return { createStore, stats }
}

export type RetainedWaveformBudget = ReturnType<typeof createRetainedWaveformBudget>

const DEFAULT_RETAINED_WAVEFORM_BYTES = 16 * 1024 * 1024

// Module state shared by every clip view model on purpose: the bound only holds when all clips draw from one budget.
export const retainedWaveformBudget = createRetainedWaveformBudget({
  maxBytes: DEFAULT_RETAINED_WAVEFORM_BYTES,
  onChange: ({ bytes, pinnedBytes }) => {
    setPerformanceBenchmarkGauge('waveform.retained-bytes', bytes)
    setPerformanceBenchmarkGauge('waveform.retained-pinned-bytes', pinnedBytes)
  },
})
