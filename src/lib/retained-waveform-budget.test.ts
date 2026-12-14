import { describe, expect, test } from 'bun:test'
import { createRetainedWaveformBudget } from './retained-waveform-budget'
import { retainWaveformData } from './retained-waveform'

const entry = (bytes: number) => retainWaveformData({
  kind: 'intervals',
  encoding: 'float32',
  channels: [new Float32Array(bytes / Float32Array.BYTES_PER_ELEMENT)],
  firstFrame: 0,
  sampleRate: 48_000,
  sourceFrameCount: 48_000,
  framesPerInterval: 16,
  intervalCount: bytes / 8,
})

describe('retained waveform budget', () => {
  test('evicts the least recently used unpinned entry first', () => {
    const budget = createRetainedWaveformBudget({ maxBytes: 300 })
    const store = budget.createStore()

    store.set('a', entry(100))
    store.set('b', entry(100))
    store.set('c', entry(100))
    expect(store.get('a')).toBeDefined()
    store.set('d', entry(100))

    expect(store.get('b')).toBeUndefined()
    expect(store.get('a')).toBeDefined()
    expect(store.get('c')).toBeDefined()
    expect(store.get('d')).toBeDefined()
    expect(budget.stats().bytes).toBe(300)
  })

  test('never evicts a pinned entry, even when pinned bytes exceed the budget', () => {
    const budget = createRetainedWaveformBudget({ maxBytes: 50 })
    const store = budget.createStore()

    store.pin(['visible-1', 'visible-2'])
    store.set('visible-1', entry(100))
    store.set('visible-2', entry(100))
    store.set('old', entry(100))

    expect(store.get('visible-1')).toBeDefined()
    expect(store.get('visible-2')).toBeDefined()
    expect(store.get('old')).toBeUndefined()
    expect(budget.stats()).toEqual({ bytes: 200, pinnedBytes: 200 })
  })

  test('unpinning makes entries evictable and counts them as most recently used', () => {
    const budget = createRetainedWaveformBudget({ maxBytes: 200 })
    const store = budget.createStore()

    store.pin(['a'])
    store.set('a', entry(100))
    store.set('b', entry(100))
    store.pin([])
    store.set('c', entry(100))

    expect(store.get('b')).toBeUndefined()
    expect(store.get('a')).toBeDefined()
    expect(store.get('c')).toBeDefined()
    expect(budget.stats().bytes).toBe(200)
  })

  test('re-pinning a retained entry protects it again', () => {
    const budget = createRetainedWaveformBudget({ maxBytes: 150 })
    const store = budget.createStore()

    store.set('a', entry(100))
    store.pin(['a'])
    store.set('b', entry(100))
    store.pin([])
    store.pin(['a'])
    store.set('c', entry(100))

    expect(store.get('a')).toBeDefined()
    expect(store.get('b')).toBeUndefined()
    expect(store.get('c')).toBeDefined()
    expect(budget.stats()).toEqual({ bytes: 200, pinnedBytes: 100 })
  })

  test('stores share one budget but keep their own keys and pins', () => {
    const budget = createRetainedWaveformBudget({ maxBytes: 100 })
    const first = budget.createStore()
    const second = budget.createStore()

    first.pin(['tile'])
    first.set('tile', entry(100))
    second.set('tile', entry(100))
    second.set('other', entry(100))

    expect(first.get('tile')).toBeDefined()
    expect(second.get('tile')).toBeUndefined()
    expect(second.get('other')).toBeDefined()
    expect(budget.stats()).toEqual({ bytes: 200, pinnedBytes: 100 })
  })

  test('clear releases an unmounted store, including its pins', () => {
    const budget = createRetainedWaveformBudget({ maxBytes: 100 })
    const gone = budget.createStore()
    const live = budget.createStore()

    gone.pin(['a'])
    gone.set('a', entry(100))
    gone.clear()
    live.set('b', entry(100))

    expect(budget.stats()).toEqual({ bytes: 100, pinnedBytes: 0 })
    expect(gone.get('a')).toBeUndefined()
    expect(live.get('b')).toBeDefined()
  })

  test('replacing a key keeps byte totals exact', () => {
    const budget = createRetainedWaveformBudget({ maxBytes: 1000 })
    const store = budget.createStore()

    store.set('a', entry(100))
    store.set('a', entry(40))

    expect(budget.stats().bytes).toBe(40)
  })

  test('reports every change to the observer', () => {
    const seen: number[] = []
    const budget = createRetainedWaveformBudget({ maxBytes: 100, onChange: ({ bytes }) => seen.push(bytes) })
    const store = budget.createStore()

    store.set('a', entry(100))
    store.set('b', entry(100))
    store.clear()

    expect(seen.at(-1)).toBe(0)
    expect(Math.max(...seen)).toBeLessThanOrEqual(100)
  })
})
