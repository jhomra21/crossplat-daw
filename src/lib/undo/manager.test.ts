import { describe, expect, test } from 'bun:test'
import { createDefaultCompressorParams } from '@daw-browser/shared'

import { createUndoManager } from './manager'
import type { HistoryEntry } from './types'

const compressorParams = createDefaultCompressorParams()

function createCompressorEntry(toThresholdDb: number, instanceId?: string): HistoryEntry {
  return {
    type: 'effect-params',
    projectId: 'project-1',
    data: {
      trackRef: 'track-ref-1',
      effect: 'compressor',
      instanceId: instanceId ? instanceId : undefined,
      from: { ...compressorParams, thresholdDb: -24 },
      to: { ...compressorParams, thresholdDb: toThresholdDb },
    },
  }
}

function createMasterCompressorEntry(toThresholdDb: number): HistoryEntry {
  return {
    type: 'effect-params',
    projectId: 'project-1',
    data: {
      effect: 'master-compressor',
      from: { ...compressorParams, thresholdDb: -24 },
      to: { ...compressorParams, thresholdDb: toThresholdDb },
    },
  }
}

const entry = (from: number, to: number): HistoryEntry => ({
  type: 'track-volume',
  projectId: 'project-1',
  data: {
    trackRef: 'track-1',
    scope: 'shared',
    from,
    to,
  },
})

describe('createUndoManager', () => {
  test('merges track compressor effect parameter entries', () => {
    const manager = createUndoManager({})

    manager.push(createCompressorEntry(-30), 'track-1:compressor')
    manager.push(createCompressorEntry(-36), 'track-1:compressor')
    manager.push(createCompressorEntry(-42), 'track-1:compressor')

    const undo = manager.snapshot().undo
    expect(undo).toHaveLength(1)
    const merged = undo[0]
    expect(merged?.type).toBe('effect-params')

    if (merged?.type === 'effect-params') {
      expect(merged.data.from).toEqual(compressorParams)
      expect(merged.data.to).toEqual({ ...compressorParams, thresholdDb: -42 })
    }
  })

  test('keeps separate effect instance parameter entries', () => {
    const manager = createUndoManager({})

    manager.push(createCompressorEntry(-30, 'compressor-a'), 'track-1:compressor')
    manager.push(createCompressorEntry(-36, 'compressor-b'), 'track-1:compressor')

    expect(manager.snapshot().undo).toEqual([
      createCompressorEntry(-30, 'compressor-a'),
      createCompressorEntry(-36, 'compressor-b'),
    ])
  })

  test('merges master compressor effect parameter entries', () => {
    const manager = createUndoManager({})

    manager.push(createMasterCompressorEntry(-30), 'master:master-compressor')
    manager.push(createMasterCompressorEntry(-36), 'master:master-compressor')
    manager.push(createMasterCompressorEntry(-42), 'master:master-compressor')

    const undo = manager.snapshot().undo
    expect(undo).toHaveLength(1)
    const merged = undo[0]
    expect(merged?.type).toBe('effect-params')

    if (merged?.type === 'effect-params') {
      expect(merged.data.from).toEqual(compressorParams)
      expect(merged.data.to).toEqual({ ...compressorParams, thresholdDb: -42 })
    }
  })
})

test('undo completion moves the executed entry without removing a newer concurrent entry', () => {
  const manager = createUndoManager({})
  const executed = entry(0.5, 0.75)
  const newer = entry(0.75, 1)
  manager.push(executed)
  manager.push(newer)

  expect(manager.reserveUndo()).toBe(newer)
  expect(manager.completeUndo(newer)).toBe(true)
  expect(manager.snapshot()).toEqual({
    undo: [executed],
    redo: [newer],
  })
})

test('does not create a redo branch when a new edit arrives during undo', () => {
  const manager = createUndoManager({})
  const executed = entry(0.5, 0.75)
  const newer = entry(0.75, 1)
  manager.push(executed)

  expect(manager.reserveUndo()).toBe(executed)
  manager.push(newer)

  expect(manager.completeUndo(executed)).toBe(true)
  expect(manager.snapshot()).toEqual({
    undo: [newer],
    redo: [],
  })
})

test('redo completion moves the executed entry without removing a newer concurrent redo entry', () => {
  const manager = createUndoManager({})
  const executed = entry(0.5, 0.75)
  const newer = entry(0.75, 1)
  manager.hydrate({ undo: [], redo: [executed, newer] })

  expect(manager.reserveRedo()).toBe(newer)
  expect(manager.completeRedo(newer)).toBe(true)
  expect(manager.snapshot()).toEqual({
    undo: [newer],
    redo: [executed],
  })
})

test('reserving undo preserves it through a merge-key push and failure restoration', () => {
  const manager = createUndoManager({})
  const executed = entry(0.5, 0.75)
  const pushed = entry(0.75, 1)
  manager.push(executed, 'track-1')

  expect(manager.reserveUndo()).toBe(executed)
  manager.push(pushed, 'track-1')
  expect(manager.snapshot().undo).toEqual([executed, pushed])
  expect(manager.restoreUndo(executed)).toBe(true)
  expect(manager.snapshot().undo).toEqual([executed, pushed])
})

test('reserving redo preserves it through a push and restores chronological undo order', () => {
  const manager = createUndoManager({})
  const prior = entry(0.25, 0.5)
  const executed = entry(0.5, 0.75)
  const pushed = entry(0.75, 1)
  manager.hydrate({ undo: [prior], redo: [executed] })

  expect(manager.reserveRedo()).toBe(executed)
  manager.push(pushed)
  expect(manager.snapshot().redo).toEqual([executed])
  expect(manager.completeRedo(executed)).toBe(true)
  expect(manager.snapshot().undo).toEqual([prior, executed, pushed])
})

test('does not restore a failed redo after a new edit invalidates redo history', () => {
  const manager = createUndoManager({})
  const executed = entry(0.5, 0.75)
  manager.hydrate({ undo: [], redo: [executed] })

  expect(manager.reserveRedo()).toBe(executed)
  manager.push(entry(0.75, 1))

  expect(manager.restoreRedo(executed)).toBe(true)
  expect(manager.snapshot()).toEqual({
    undo: [entry(0.75, 1)],
    redo: [],
  })
})

test('hydration preserves an active undo reservation through completion', () => {
  const manager = createUndoManager({})
  const executed = entry(0.5, 0.75)
  manager.push(executed)
  expect(manager.reserveUndo()).toBe(executed)

  manager.hydrate({ undo: [executed], redo: [] })

  expect(manager.completeUndo(executed)).toBe(true)
  expect(manager.snapshot()).toEqual({ undo: [], redo: [executed] })
})

test('hydration preserves an active redo reservation through completion', () => {
  const manager = createUndoManager({})
  const executed = entry(0.5, 0.75)
  manager.hydrate({ undo: [], redo: [executed] })
  expect(manager.reserveRedo()).toBe(executed)

  manager.hydrate({ undo: [], redo: [executed] })

  expect(manager.completeRedo(executed)).toBe(true)
  expect(manager.snapshot()).toEqual({ undo: [executed], redo: [] })
})

test('hydration preserves an active redo reservation through failure restoration', () => {
  const manager = createUndoManager({})
  const executed = entry(0.5, 0.75)
  manager.hydrate({ undo: [], redo: [executed] })
  expect(manager.reserveRedo()).toBe(executed)

  manager.hydrate({ undo: [], redo: [executed] })

  expect(manager.restoreRedo(executed)).toBe(true)
  expect(manager.snapshot()).toEqual({ undo: [], redo: [executed] })
})

test('hydration removes the reserved duplicate occurrence after persisted entries are prepended', () => {
  const manager = createUndoManager({})
  const duplicate = entry(0.5, 0.75)
  const middle = entry(0.75, 1)
  manager.hydrate({ undo: [duplicate, middle, duplicate], redo: [] })
  expect(manager.reserveUndo()).toBe(duplicate)

  manager.hydrate({ undo: [entry(-1, 0), duplicate, middle, duplicate], redo: [] })

  expect(manager.completeUndo(duplicate)).toBe(true)
  expect(manager.snapshot()).toEqual({
    undo: [entry(-1, 0), duplicate, middle],
    redo: [duplicate],
  })
})
// A reserved place, and how it could go wrong:
// - an edit made after it ends up below it, or merges with the edit before it
// - Undo or Redo treats the unfilled place as a step
// - the place is saved, or lost when the stored history arrives
// - it takes a slot of the limit, or a filled step outlives newer ones
// - filling it keeps a redo step undone before it, or drops one undone after it, or one whose undo or redo is under way
// - releasing it drops a redo step

describe('a reserved place', () => {
  const steps = (manager: ReturnType<typeof createUndoManager>) => manager.snapshot().undo.map((item) => item.type === 'track-volume' ? item.data.to : item.type)

  test('puts its step below the edits made after it was reserved', () => {
    const manager = createUndoManager({})
    manager.push(entry(0, 1))
    const place = manager.reservePlace()
    manager.push(entry(2, 3))
    expect(steps(manager)).toEqual([1, 3])
    place.fill(entry(1, 2))
    expect(steps(manager)).toEqual([1, 2, 3])
  })

  test('is not a step while it is unfilled', () => {
    const manager = createUndoManager({})
    const place = manager.reservePlace()
    expect(manager.canUndo()).toBe(false)
    expect(manager.reserveUndo()).toBeUndefined()
    manager.push(entry(0, 1))
    const second = manager.reservePlace()
    const undone = manager.reserveUndo()

    if (!undone) throw new Error('Expected the edit below the place.')
    expect(undone.data).toMatchObject({ to: 1 })
    manager.completeUndo(undone)
    expect(manager.canUndo()).toBe(false)
    second.fill(entry(1, 2))
    place.fill(entry(-1, 0))
    expect(steps(manager)).toEqual([0, 2])
    expect(manager.canRedo()).toBe(true)
  })

  const undoOne = (manager: ReturnType<typeof createUndoManager>) => {
    const undone = manager.reserveUndo()

    if (!undone) throw new Error('Expected a step to undo.')
    manager.completeUndo(undone)
  }

  const redoable = (manager: ReturnType<typeof createUndoManager>) => manager.snapshot().redo.map((item) => item.type === 'track-volume' ? item.data.to : item.type)

  test('filled, drops the steps undone before it was reserved and keeps those undone after', () => {
    const manager = createUndoManager({})
    manager.push(entry(0, 1))
    undoOne(manager)
    const place = manager.reservePlace()
    manager.push(entry(1, 2))
    undoOne(manager)
    place.fill(entry(8, 9))
    expect([steps(manager), redoable(manager)]).toEqual([[9], [2]])

    const old = createUndoManager({})
    old.push(entry(0, 1))
    undoOne(old)
    old.reservePlace().fill(entry(8, 9))
    expect(redoable(old)).toEqual([])
  })

  test('filled during an undo, keeps the step pressed after it was reserved and drops the one pressed before', () => {
    const after = createUndoManager({})
    const place = after.reservePlace()
    after.push(entry(1, 2))
    const undone = after.reserveUndo()
    place.fill(entry(8, 9))

    if (!undone) throw new Error('Expected a step.')
    after.completeUndo(undone)
    expect([steps(after), redoable(after)]).toEqual([[9], [2]])

    for (const order of ['fill first', 'undo first']) {
      const before = createUndoManager({})
      before.push(entry(1, 2))
      const pressed = before.reserveUndo()
      const later = before.reservePlace()

      if (!pressed) throw new Error('Expected a step.')

      if (order === 'fill first') later.fill(entry(8, 9))
      before.completeUndo(pressed)

      if (order === 'undo first') later.fill(entry(8, 9))
      expect([steps(before), redoable(before)]).toEqual([[9], []])
    }
  })

  test('filled during a redo that fails, keeps the step only if it was undone after the place was reserved', () => {
    for (const undoneFirst of [true, false]) {
      const manager = createUndoManager({})
      manager.push(entry(1, 2))

      if (undoneFirst) undoOne(manager)
      const place = manager.reservePlace()

      if (!undoneFirst) undoOne(manager)
      const redone = manager.reserveRedo()
      place.fill(entry(8, 9))

      if (!redone) throw new Error('Expected a step to redo.')
      manager.restoreRedo(redone)
      expect([steps(manager), redoable(manager)]).toEqual([[9], undoneFirst ? [] : [2]])
    }
  })

  test('filled after the stored history arrived, still keeps a step undone after it was reserved', () => {
    const manager = createUndoManager({})
    const place = manager.reservePlace()
    manager.push(entry(1, 2))
    undoOne(manager)
    manager.hydrate({ undo: [entry(0, 1)], redo: manager.snapshot().redo })
    place.fill(entry(8, 9))
    expect([steps(manager), redoable(manager)]).toEqual([[1, 9], [2]])
    manager.push(entry(2, 3))
    expect(redoable(manager)).toEqual([])
  })

  test('released, leaves both stacks as they were', () => {
    const manager = createUndoManager({})
    manager.push(entry(0, 1))
    manager.push(entry(1, 2))
    const undone = manager.reserveUndo()

    if (undone) manager.completeUndo(undone)
    const place = manager.reservePlace()
    place.release()
    place.fill(entry(8, 9))
    expect(steps(manager)).toEqual([1])
    expect(manager.canRedo()).toBe(true)
  })

  test('released during an undo that fails, puts the undone step back where it was', () => {
    const manager = createUndoManager({})
    const place = manager.reservePlace()
    manager.push(entry(0, 1))
    manager.push(entry(1, 2))
    const undone = manager.reserveUndo()

    if (!undone) throw new Error('Expected a step.')
    place.release()
    manager.push(entry(2, 3))
    manager.restoreUndo(undone)
    expect(steps(manager)).toEqual([1, 2, 3])
  })

  test('keeps the edits on its two sides apart, and lets the ones above it merge', () => {
    const manager = createUndoManager({})
    manager.push(entry(0, 1), 'volume')
    const place = manager.reservePlace()
    manager.push(entry(1, 2), 'volume')
    manager.push(entry(2, 3), 'volume')
    place.release()
    manager.push(entry(3, 4), 'volume')
    expect(steps(manager)).toEqual([1, 4])
  })

  test('does not count towards the limit, and its step is the first to go when newer ones fill it', () => {
    const manager = createUndoManager({ max: 2 })
    manager.push(entry(0, 1))
    const place = manager.reservePlace()
    manager.push(entry(2, 3))
    expect(steps(manager)).toEqual([1, 3])
    place.fill(entry(1, 2))
    expect(steps(manager)).toEqual([2, 3])
    const old = manager.reservePlace()
    manager.push(entry(3, 4))
    manager.push(entry(4, 5))
    old.fill(entry(9, 10))
    expect(steps(manager)).toEqual([4, 5])
  })

  test('is never saved, and keeps its place when the stored history arrives', () => {
    const saved: number[] = []
    const manager = createUndoManager({ onChange: (state) => { saved.push(state.undo.length) } })
    manager.push(entry(1, 2))
    const place = manager.reservePlace()
    manager.push(entry(3, 4))
    manager.hydrate({ undo: [entry(0, 1), entry(1, 2), entry(3, 4)], redo: [] })
    expect(saved).toEqual([1, 2, 3])
    place.fill(entry(2, 3))
    expect(steps(manager)).toEqual([1, 2, 3, 4])
  })
})
