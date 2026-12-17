// Page side of the browser spectrum E2E (driver: portable-spectrum.browser.test.ts). The production portable controller plays a
// 440 Hz Synth note through the real worklet and WASM core, and the spectrum is delivered the way the Effects panel receives it.
import { createDefaultSynthParams, createDefaultSpectrumSettings } from '@daw-browser/shared'
import type { SpectrumFrame } from '@daw-browser/audio-engine/audio-engine'
import { createSpectrumFrameDelivery } from './spectrum-frame-delivery'
import { compileLivePlaybackSnapshot, type LivePlaybackTransport } from '~/lib/live-playback-snapshot'
import { createPortableBrowserPlaybackController } from '~/lib/portable-browser-playback-controller'
import { drawSpectrumCurve } from '~/lib/spectrum-render'
import type { RuntimeTrack } from '~/lib/timeline-runtime-types'

const sampleRate = 48_000
const lineColor = '#ff0000'

const tracks: RuntimeTrack[] = [{
  id: 'synth', kind: 'instrument', name: 'Synth', volume: 1,
  clips: [{
    id: 'clip', name: 'Notes', color: '#888', startSec: 0, duration: 8, midiOffsetBeats: 0,
    midi: { wave: 'sine', notes: [{ id: 'a4', beat: 0, length: 16, pitch: 69, velocity: 1 }], cc: [], mappings: [] },
  }],
}]

const peakHertz = (frame: SpectrumFrame) => {
  let peak = 0

  for (let bin = 1; bin < frame.data.length; bin += 1) {
    if (frame.data[bin] > frame.data[peak]) peak = bin
  }

  return peak * sampleRate / (frame.fftSize ?? frame.data.length * 2)
}

const linePixels = (frame: SpectrumFrame) => {
  const canvas = document.createElement('canvas')
  canvas.width = 400
  canvas.height = 120
  const context = canvas.getContext('2d')

  if (!context) throw new Error('No 2d canvas context.')
  drawSpectrumCurve(context, frame, null, canvas.width, canvas.height, { background: '#000000', grid: '#000000', line: lineColor })
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
  let count = 0

  for (let index = 0; index < data.length; index += 4) {
    if (data[index] > 200 && data[index + 1] < 60 && data[index + 2] < 60) count += 1
  }

  return count
}

const run = async () => {
  const context = new AudioContext({ latencyHint: 'interactive', sampleRate })
  await context.resume()

  const compileSnapshot = async (transport: LivePlaybackTransport) => compileLivePlaybackSnapshot({
    revision: 1, bpm: 120, transport, tracks,
    renderState: { fx: { masterVolume: 1, masterFxInstances: [], trackFx: { synth: { instances: [], instrument: { kind: 'synth', instanceId: 'synth-1', params: createDefaultSynthParams() } } } }, automationEnvelopes: [] },
    sidechainRoutes: [],
  })

  const faults: string[] = []
  const controller = createPortableBrowserPlaybackController({ compileSnapshot, getAudioContext: () => context, reportFault: (message) => faults.push(message) })
  const settings = createDefaultSpectrumSettings()
  const results: Record<string, boolean> = {}
  const frames: Array<SpectrumFrame | null> = []
  let sampled = 0
  let wake: (() => void) | undefined

  // Counts what the panel's frame loop reads and requests, so the test can say nothing was asked for when there was nothing to read.
  const subscribe = (targetId: string) => createSpectrumFrameDelivery({
    isNativePrepared: () => false,
    subscribeNative: () => () => undefined,
    hasBrowserSource: () => controller.hasSpectrumSource(targetId),
    subscribeBrowserSource: controller.subscribeSpectrumSource,
    readBrowserFrame: () => {
      sampled += 1

      return controller.readSpectrum(targetId, settings)
    },
    scheduler: { request: (callback) => requestAnimationFrame(callback), cancel: (id) => cancelAnimationFrame(id) },
    deliver: (frame) => { frames.push(frame); wake?.() },
  })

  const next = (label: string, predicate: () => boolean) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { wake = undefined; reject(new Error(`Timed out waiting for ${label}.`)) }, 15_000)

    wake = () => {
      if (!predicate()) return
      clearTimeout(timer)
      wake = undefined
      resolve()
    }

    wake()
  })

  const stopMaster = subscribe('master')
  const stopTrack = subscribe('synth')
  const idleReads = sampled
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  results['no session: nothing is read for the master or a track'] = sampled === idleReads && sampled === 0

  const transport: LivePlaybackTransport = { state: 'playing', playheadSec: 0, loopEnabled: false, loopStartSec: 0, loopEndSec: 0 }

  if (await controller.start(transport) !== 'started') throw new Error(`The portable controller did not start: ${faults.join(' | ')}`)
  await next('a master frame with signal', () => frames.some((frame) => frame !== null))
  const master = frames.findLast((frame) => frame !== null) ?? null
  const hertz = master ? peakHertz(master) : 0
  results['master: a frame arrives while the tone plays'] = master !== null
  results['master: the peak is the 440 Hz tone'] = Math.abs(hertz - 440) < 50
  results['master: the curve canvas draws the frame'] = master !== null && linePixels(master) > 20
  results['track: no source, so the track is never read'] = !controller.hasSpectrumSource('synth') && controller.readSpectrum('synth', settings) === null

  stopMaster()
  const afterStop = sampled
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  results['unsubscribed: the master is not read again'] = sampled === afterStop
  stopTrack()

  Object.assign(window, { __browserFixtureResults: results, __browserFixtureData: { peakHertz: hertz, reads: sampled } })
  await controller.destroy()
}

run().catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
