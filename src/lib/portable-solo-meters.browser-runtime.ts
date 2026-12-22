// Page side of the solo meter E2E (driver: portable-solo-meters.browser.test.ts). The production portable controller plays a tone on two
// Synth tracks through the real worklet and WASM core; Solo on one of them is adopted live and the track meters are read the way the
// mixer receives them.
import { createDefaultSynthParams } from '@daw-browser/shared'
import type { TrackStereoLevels } from '@daw-browser/audio-engine/audio-engine'
import { compileLivePlaybackSnapshot, type LivePlaybackTransport } from '~/lib/live-playback-snapshot'
import { createPortableBrowserPlaybackController } from '~/lib/portable-browser-playback-controller'
import type { RuntimeTrack } from '~/lib/timeline-runtime-types'

const audible = (levels: TrackStereoLevels | undefined) => levels !== undefined && Math.max(levels.left, levels.right) > 0.001
const silent = (levels: TrackStereoLevels | undefined) => levels !== undefined && levels.left === 0 && levels.right === 0

const track = (id: string, soloed: boolean): RuntimeTrack => ({
  id, kind: 'instrument', name: id, volume: 1, soloed,
  clips: [{
    id: `${id}-clip`, name: 'Notes', color: '#888', startSec: 0, duration: 30, midiOffsetBeats: 0,
    midi: { wave: 'sine', notes: [{ id: 'a4', beat: 0, length: 60, pitch: 69, velocity: 1 }], cc: [], mappings: [] },
  }],
})

const run = async () => {
  const context = new AudioContext({ latencyHint: 'interactive', sampleRate: 48_000 })
  await context.resume()
  const synthFx = (id: string) => ({ instances: [], instrument: { kind: 'synth' as const, instanceId: id, params: createDefaultSynthParams() } })
  let soloedId: string | undefined

  const compileSnapshot = async (transport: LivePlaybackTransport) => compileLivePlaybackSnapshot({
    revision: 1, bpm: 120, transport, tracks: ['a', 'b'].map((id) => track(id, id === soloedId)),
    renderState: { fx: { masterVolume: 1, masterFxInstances: [], trackFx: { a: synthFx('synth-a'), b: synthFx('synth-b') } }, automationEnvelopes: [] },
    sidechainRoutes: [],
  })

  const faults: string[] = []

  const controller = createPortableBrowserPlaybackController({
    compileSnapshot,
    // The mixer state is what this scenario edits; the app's own fingerprint covers it among the rest.
    fingerprintSnapshot: (snapshot) => JSON.stringify(snapshot.tracks.map(({ id, volume, muted, soloed }) => ({ id, volume, muted, soloed }))),
    getAudioContext: () => context,
    reportFault: (message) => faults.push(message),
  })

  const levels = new Map<string, TrackStereoLevels>()
  let master: TrackStereoLevels | undefined
  let wake: (() => void) | undefined
  controller.subscribeTrackLevels((batch) => { batch.forEach((entry, id) => levels.set(id, entry)); wake?.() })
  controller.subscribeMasterLevels((entry) => { master = entry; wake?.() })

  const next = (label: string, predicate: () => boolean) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { wake = undefined; reject(new Error(`Timed out waiting for ${label}: ${JSON.stringify({ a: levels.get('a'), b: levels.get('b'), master, faults })}`)) }, 15_000)

    wake = () => {
      if (!predicate()) return
      clearTimeout(timer)
      wake = undefined
      resolve()
    }

    wake()
  })

  const results: Record<string, boolean> = {}
  const transport: LivePlaybackTransport = { state: 'playing', playheadSec: 0, loopEnabled: false, loopStartSec: 0, loopEndSec: 0 }
  const loop = { loopEnabled: false, loopStartSec: 0, loopEndSec: 0 }

  if (await controller.start(transport) !== 'started') throw new Error(`The portable controller did not start: ${faults.join(' | ')}`)
  await next('both tracks metering the tone', () => audible(levels.get('a')) && audible(levels.get('b')))
  results['no solo: both track meters show the tone'] = true

  soloedId = 'a'
  results['solo: the live adoption is carried'] = await controller.adoptSchedule(loop) === 'adopted'
  await next('the master and the soloed track still metering with the other track silent', () => audible(levels.get('a')) && audible(master) && silent(levels.get('b')))
  results['solo: the soloed track still shows its level'] = audible(levels.get('a'))
  results['solo: the master still shows level'] = audible(master)
  results['solo: the track silenced by the solo shows no level'] = silent(levels.get('b'))

  soloedId = undefined
  results['solo off: the live adoption is carried'] = await controller.adoptSchedule(loop) === 'adopted'
  await next('the silenced track metering again', () => audible(levels.get('b')))
  results['solo off: the track meter shows the tone again'] = audible(levels.get('b'))
  results['no fault was reported'] = faults.length === 0

  Object.assign(window, { __browserFixtureResults: results })
  await controller.destroy()
}

run().catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
