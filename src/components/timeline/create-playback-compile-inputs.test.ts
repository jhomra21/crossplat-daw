import { expect, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'
import { notifyLocalProjectChanged } from '~/lib/local-project-changes'
import { createPlaybackCompileInputs } from './create-playback-compile-inputs'

test('the inputs are one object until a value, a stored row or the project changes', () => {
  createRoot((dispose) => {
    const [projectId, setProjectId] = createSignal('compile-inputs-a')
    const [bpm, setBpm] = createSignal(120)
    const inputs = createPlaybackCompileInputs({ projectId, read: () => ({ bpm: bpm(), held: new Map() }) })

    const expectChangedOnceBy = (change: () => void) => {
      const before = inputs()
      expect(inputs()).toBe(before)
      change()
      flush()
      const after = inputs()
      expect(after).not.toBe(before)
      expect(inputs()).toBe(after)
    }

    expectChangedOnceBy(() => { setBpm(90) })
    expectChangedOnceBy(() => { notifyLocalProjectChanged('compile-inputs-a') })
    expectChangedOnceBy(() => { setProjectId('compile-inputs-b') })
    const before = inputs()
    notifyLocalProjectChanged('compile-inputs-a')
    expect(inputs()).toBe(before)
    dispose()
  })
})
