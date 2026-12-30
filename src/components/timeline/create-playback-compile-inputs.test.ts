import { expect, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'
import type { Track } from '@daw-browser/timeline-core/types'
import { notifyLocalProjectChanged } from '~/lib/local-project-changes'
import { createPlaybackCompileInputs } from './create-playback-compile-inputs'

const track = (volume: number, freeze?: Track['freeze']): Track => ({ id: 'track', name: 'Track', volume, clips: [], muted: false, soloed: false, freeze })

const freeze: NonNullable<Track['freeze']> = {
  version: 1, id: 'freeze', trackId: 'track', renderedBpm: 120, segments: [], windows: [], clipWindowIds: {}, lockedInputsFingerprint: '', clipsFingerprintAtFreeze: '', vst3: [], createdAt: 0,
  renderedWith: { runtime: 'browser', timeSignature: { numerator: 4, denominator: 4 }, sampleRate: 48_000, tail: { thresholdDbfs: -90, holdSec: 1, maximumSec: 10 } },
}

const mount = (initial: Track[], check: (rig: {
  setTracks: (tracks: Track[]) => void
  setBpm: (bpm: number) => void
  setProjectId: (projectId: string) => void
  changedBy: (change: () => void) => boolean
}) => void) => createRoot((dispose) => {
  const [projectId, setProjectId] = createSignal('compile-inputs-a')
  const [tracks, setTracks] = createSignal(initial)
  const [bpm, setBpm] = createSignal(120)
  const inputs = createPlaybackCompileInputs({ projectId, tracks, read: () => ({ bpm: bpm() }) })

  check({
    setTracks: (next) => { setTracks(next) },
    setBpm: (next) => { setBpm(next) },
    setProjectId: (next) => { setProjectId(next) },
    changedBy: (change) => {
      const before = inputs()
      change()
      flush()
      const after = inputs()
      expect(inputs()).toBe(after)

      return after !== before
    },
  })
  dispose()
})

test('the inputs change with a value a compile reads, and stay one object when saving reloads the same values', () => {
  mount([track(1)], ({ setTracks, setBpm, setProjectId, changedBy }) => {
    expect(changedBy(() => setBpm(90))).toBe(true)
    expect(changedBy(() => setTracks([track(0.5)]))).toBe(true)
    expect(changedBy(() => { setTracks([track(0.5)]); notifyLocalProjectChanged('compile-inputs-a') })).toBe(false)
    expect(changedBy(() => { setBpm(100); flush(); setBpm(90) })).toBe(true)
    expect(changedBy(() => setProjectId('compile-inputs-b'))).toBe(true)
  })
})

test('with a frozen track, a stored change is a change: its file may be gone', () => {
  mount([track(1, freeze)], ({ changedBy }) => {
    expect(changedBy(() => notifyLocalProjectChanged('compile-inputs-a'))).toBe(true)
    expect(changedBy(() => notifyLocalProjectChanged('compile-inputs-other'))).toBe(false)
  })
})

test('a change another tab saves is a change: the compile reads the stored automation', async () => {
  const otherTab = new BroadcastChannel('daw-local-project-changes')
  const inputs = createRoot(() => createPlaybackCompileInputs({ projectId: () => 'compile-inputs-tabs', tracks: () => [track(1)], read: () => ({}) }))
  const heard = new BroadcastChannel('daw-local-project-changes')

  const save = async (projectId: string) => {
    const arrived = new Promise<void>((resolve) => { heard.onmessage = () => resolve() })
    otherTab.postMessage(projectId)
    await arrived
  }

  try {
    const before = inputs()
    await save('compile-inputs-other')
    expect(inputs()).toBe(before)
    await save('compile-inputs-tabs')
    expect(inputs()).not.toBe(before)
  } finally {
    otherTab.close()
    heard.close()
  }
})
