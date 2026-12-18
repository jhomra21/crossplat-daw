// Page side of the browser spectrum E2E (driver: portable-spectrum.browser.test.ts). The production portable controller plays a
// 440 Hz Synth note beside a silent track through the real worklet and WASM core, and the spectrum of a track and of the master
// is delivered the way the Effects panel receives it.
import { createDefaultSynthParams, createDefaultSpectrumSettings } from '@daw-browser/shared'
import type { SpectrumFrame } from '@daw-browser/audio-engine/audio-engine'
import { nativeGraphNodeId } from '@daw-browser/audio-engine/native-host-wire'
import { createSpectrumFrameDelivery } from './spectrum-frame-delivery'
import { compileLivePlaybackSnapshot, type LivePlaybackTransport } from '~/lib/live-playback-snapshot'
import { createPortableBrowserPlaybackController } from '~/lib/portable-browser-playback-controller'
import { drawSpectrumCurve } from '~/lib/spectrum-render'
import type { RuntimeTrack } from '~/lib/timeline-runtime-types'

type WorkletControl = { type?: string; nodeId?: string }

const sampleRate = 48_000
const lineColor = '#ff0000'

const tracks: RuntimeTrack[] = [{
  id: 'synth', kind: 'instrument', name: 'Synth', volume: 1,
  clips: [{
    id: 'clip', name: 'Notes', color: '#888', startSec: 0, duration: 8, midiOffsetBeats: 0,
    midi: { wave: 'sine', notes: [{ id: 'a4', beat: 0, length: 16, pitch: 69, velocity: 1 }], cc: [], mappings: [] },
  }],
}, { id: 'quiet', kind: 'instrument', name: 'Quiet', volume: 1, clips: [] }]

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

  const synthFx = (id: string) => ({ instances: [], instrument: { kind: 'synth' as const, instanceId: id, params: createDefaultSynthParams() } })

  const compileSnapshot = async (transport: LivePlaybackTransport) => compileLivePlaybackSnapshot({
    revision: 1, bpm: 120, transport, tracks,
    renderState: { fx: { masterVolume: 1, masterFxInstances: [], trackFx: { synth: synthFx('synth-1'), quiet: synthFx('synth-2') } }, automationEnvelopes: [] },
    sidechainRoutes: [],
  })

  // What the page tells the worklet: the selection messages show that the core is told to stop analysing.
  const selections: string[] = []
  const post = MessagePort.prototype.postMessage

  const observed = function (this: MessagePort, message: WorkletControl, options?: StructuredSerializeOptions) {
    if (message.type === 'spectrum-node' && message.nodeId !== undefined) selections.push(message.nodeId)

    return post.call(this, message, options)
  }

  Object.defineProperty(MessagePort.prototype, 'postMessage', { value: observed, configurable: true, writable: true })

  const faults: string[] = []
  const controller = createPortableBrowserPlaybackController({ compileSnapshot, getAudioContext: () => context, reportFault: (message) => faults.push(message) })
  const settings = createDefaultSpectrumSettings()
  const results: Record<string, boolean> = {}
  let requested = 0
  let wake: (() => void) | undefined

  const requestFrame = (callback: () => void) => {
    requested += 1

    return requestAnimationFrame(callback)
  }

  // One panel's frame loop. Its listener keeps every delivery, and the scheduler counts what the panel asks the browser for.
  const subscribe = (targetId: string) => {
    const frames: Array<SpectrumFrame | null> = []

    const stop = createSpectrumFrameDelivery({
      isNativePrepared: () => false,
      subscribeNative: () => () => undefined,
      subscribeBrowser: (listener) => controller.subscribeSpectrum(targetId, settings, listener),
      scheduler: { request: requestFrame, cancel: (id) => cancelAnimationFrame(id) },
      deliver: (frame) => { frames.push(frame); wake?.() },
    })

    return { frames, stop, latest: () => frames.findLast((frame) => frame !== null) ?? null }
  }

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

  const frames = (view: { frames: Array<SpectrumFrame | null> }) => view.frames.filter((frame) => frame !== null)
  const forNode = (view: { frames: Array<SpectrumFrame | null> }, id: string) => frames(view).filter((frame) => frame.nodeId === nativeGraphNodeId(id))
  // The master's id is the graph's, which the first selection after the start named.
  const masterNodeId = () => selections[0] === undefined ? undefined : BigInt(selections[0])
  const idle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  const loud = (frame: SpectrumFrame) => frame.data.some((level) => level > 0)

  const master = subscribe('master')
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  results['no session: nothing is requested from the browser and nothing is selected'] = requested === 0 && selections.length === 0 && master.frames.length === 0

  const transport: LivePlaybackTransport = { state: 'playing', playheadSec: 0, loopEnabled: false, loopStartSec: 0, loopEndSec: 0 }

  if (await controller.start(transport) !== 'started') throw new Error(`The portable controller did not start: ${faults.join(' | ')}`)
  await next('a master frame with signal', () => frames(master).some(loud))
  const masterFrame = master.latest()
  const masterHertz = masterFrame ? peakHertz(masterFrame) : 0
  results['master: a frame arrives while the tone plays'] = masterFrame !== null && masterFrame.nodeId === masterNodeId()
  results['master: the peak is the 440 Hz tone'] = Math.abs(masterHertz - 440) < 50
  results['master: the curve canvas draws the frame'] = masterFrame !== null && linePixels(masterFrame) > 20

  const synth = subscribe('synth')
  await next('a synth frame with signal', () => forNode(synth, 'synth').some(loud))
  const synthFrame = forNode(synth, 'synth').findLast(loud)
  const synthHertz = synthFrame ? peakHertz(synthFrame) : 0
  results['track: the synth track delivers its own frame'] = synthFrame !== undefined && frames(synth).every((frame) => frame.nodeId === nativeGraphNodeId('synth'))
  results['track: the peak is the 440 Hz tone'] = Math.abs(synthHertz - 440) < 50
  results['track: the master hears the selection move, so its display clears'] = master.frames.at(-1) === null

  const quiet = subscribe('quiet')
  await next('a frame of the silent track', () => forNode(quiet, 'quiet').length > 0)
  const quietFrames = forNode(quiet, 'quiet')
  results['silent track: no bin is above the floor'] = quietFrames.length > 0 && quietFrames.every((frame) => !loud(frame))
  quiet.stop()

  await next('the synth frame after the silent track released', () => synth.frames.length > 0 && synth.frames.at(-1) !== null && forNode(synth, 'synth').length > 0)
  synth.stop()
  const masterBefore = frames(master).length
  await next('the master frames after the track released', () => frames(master).length > masterBefore + 1)
  const masterAgain = master.latest()
  results['master: still peaks at 440 Hz once the tracks are released'] = masterAgain !== null && masterAgain.nodeId === masterNodeId() && Math.abs(peakHertz(masterAgain) - 440) < 50

  await controller.pause(0.5)
  await next('the display cleared by the pause', () => master.frames.at(-1) === null)
  const delivered = master.frames.length
  await idle(400)
  results['pause: the display clears and the worklet frames that keep arriving are not shown'] = master.frames.length === delivered

  master.stop()
  const afterRelease = delivered
  const selectedLast = selections.at(-1)
  await idle(400)
  results['unsubscribed: the worklet is told to stop (node 0)'] = selectedLast === '0'
  results['unsubscribed: no further frame arrives'] = master.frames.length === afterRelease
  results['no selection message named a node twice in a row'] = selections.every((nodeId, index) => nodeId !== selections[index - 1])

  Object.assign(window, { __browserFixtureResults: results, __browserFixtureData: { masterHertz, synthHertz, selections, requested, frames: { master: master.frames.length, quiet: quiet.frames.length } } })
  Object.defineProperty(MessagePort.prototype, 'postMessage', { value: post, configurable: true, writable: true })
  await controller.destroy()
}

run().catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
