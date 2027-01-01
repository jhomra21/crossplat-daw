import { expect, test } from 'bun:test'
import { createDefaultChorusParams, createDefaultDelayParams, createDefaultSpectralParams, createDefaultTremoloParams } from '@daw-browser/shared'
import { encodeChorusProcessorState, encodeDelayProcessorState, encodeSpectralProcessorState, encodeTremoloProcessorState, processorSchemaVersion } from '@daw-browser/audio-core-contract'
import type { PortableWasmStatusMessage } from './portable-wasm-protocol'

// While the transport stands, the v2 host renders the song's first frames ahead, so Play is heard without the effects' delay.
// The song here has something in those frames that a prepared start could lose or play twice: a clip through a spectral effect, a
// note of a synth and a volume ramp.
const hostV2Url = new URL('../../../public/audio-worklets/daw-portable-audio-core-host-v2.js', import.meta.url)
const wasmUrl = new URL('../../../native/build/audio-core-wasm/audio-core/daw-audio-core-wasm.wasm', import.meta.url)
const latency = 2_048
const songFrames = 48_000

const mixer = (instanceId: number) => ({
  instanceId, gain: 1, pan: 0, muted: false, soloed: false, parameterTargets: [{ id: 'mixer.gain', target: 26, minValue: 0, maxValue: 4 }],
})

const synth = {
  version: 1, kind: 'synth', voiceCapacity: 8, outputLayout: 'stereo', parameterTargets: [],
  oscillators: [
    { enabled: true, waveform: 0, level: 0.8, octave: 0, semitone: 0, detuneCents: 0, morph: 0 },
    { enabled: false, waveform: 0, level: 0, octave: 0, semitone: 0, detuneCents: 0, morph: 0 },
  ],
  noiseEnabled: false, noiseLevel: 0, filterEnabled: false, filterMode: 0, filterSlope: 0, filterCutoffHz: 4000, filterResonance: 0,
  filterHighpassHz: 20, hiQuality: false, filterKeyTracking: 0, filterEnvelopeAmountOctaves: 0, filterAttackMs: 0, filterDecayMs: 0,
  filterSustain: 1, filterReleaseMs: 0, ampAttackMs: 0, ampDecayMs: 0, ampSustain: 0.8, ampReleaseMs: 1, lfoEnabled: false,
  lfoWaveform: 0, lfoRateHz: 1, lfoPitchCents: 0, lfoFilterOctaves: 0, lfoAmplitude: 0, lfoPan: 0, outputGain: 0.3, outputPan: 0,
}

const node = { inputLayout: 'stereo', outputLayout: 'stereo', latencyFrames: 0, processorOrder: [] }

const graph = {
  version: 1, revision: 1, masterNodeId: 'master', assets: [],
  nodes: [
    { ...node, id: 'clip', kind: 'source', mixer: mixer(100), latencyFrames: latency, processorOrder: [{
      id: 'spectral', instanceId: 31, kind: 'spectral', kindId: 15, stateVersion: 2, state: encodeSpectralProcessorState({ ...createDefaultSpectralParams(), fftSize: latency }),
      parameterTargets: [], bypassed: false, latencyFrames: latency, tailFrames: 0,
    }] },
    { ...node, id: 'keys', kind: 'instrument', mixer: mixer(101), instrument: synth },
    { ...node, id: 'master', kind: 'master', mixer: mixer(900) },
  ],
  // The synth waits for the clip's effect.
  edges: [['clip', 0], ['keys', latency]].map(([id, pdcDelayFrames]) => ({
    version: 1, id: `${id}-master`, fromNodeId: id, toNodeId: 'master', gain: 1, tap: 'post-fader', sidechain: false, pdcDelayFrames,
  })),
}

type ProcessorOrder = { id: string, instanceId: number, kind: string, kindId: number, stateVersion: number, state: Uint8Array,
  parameterTargets: never[], bypassed: boolean, latencyFrames: number, tailFrames: number }[]

const effect = { parameterTargets: [], bypassed: false, latencyFrames: 0, tailFrames: 0 }

const freeLfo: ProcessorOrder = [{ ...effect, id: 'chorus', instanceId: 32, kind: 'chorus', kindId: 4, stateVersion: 2,
  state: encodeChorusProcessorState({ ...createDefaultChorusParams(), rateHz: 0.7 }) }]

const syncedLfo: ProcessorOrder = [{ ...effect, id: 'tremolo', instanceId: 33, kind: 'tremolo', kindId: 7, stateVersion: 2,
  state: encodeTremoloProcessorState({ ...createDefaultTremoloParams(), sync: true, division: 5 }) }]

// Reproducible noise.
const noise = () => {
  let state = 1

  return Float32Array.from({ length: songFrames }, () => {
    state = (state * 48_271) % 2_147_483_647

    return state / 2_147_483_647 - 0.5
  })
}

const openSong = async (keysEffects: ProcessorOrder = []) => {
  const { DawPortableAudioCoreHost } = await import(hostV2Url.href)
  const messages: PortableWasmStatusMessage[] = []
  const host = new DawPortableAudioCoreHost({ sampleRate: 48_000, postMessage: (message: PortableWasmStatusMessage) => messages.push(message), close: () => undefined })
  expect(await host.initialize({ wasmBytes: await Bun.file(wasmUrl).arrayBuffer(), contractHash: 'test-contract', maxFramesPerBlock: 128 })).toBe(true)
  const send = <Message extends { type: string }>(message: Message) => host.handleMessage({ version: 2, ...message })
  send({ type: 'prepare-graph', requestId: 1, snapshot: { ...graph, nodes: graph.nodes.map((entry) => entry.id === 'keys' ? { ...entry, processorOrder: keysEffects } : entry) } })
  send({ type: 'publish-graph', requestId: 2, revision: 1 })
  send({ type: 'transport', requestId: 3, epoch: 1, running: false, frame: 0 })
  send({ type: 'install-schedule', requestId: 4, schedule: {
    revision: 1, transportEpoch: 1, sampleRateHz: 48_000, bpm: 120, timeOrigin: { timelineSec: 0, frame: 0 }, events: [
      { frame: 0, sequence: 1, type: 'parameter-ramp', target: { kind: 'parameter', scope: 'track', trackId: 'clip', parameterId: 'mixer.gain' },
        startFrame: 0, endFrame: 6_000, interpolation: 'linear', startValue: 0.2, endValue: 1 },
      { frame: 300, sequence: 2, type: 'note-on', target: { kind: 'instrument', trackId: 'keys' }, noteId: 1, pitch: 72, velocity: 0.8 },
      { frame: 5_000, sequence: 3, type: 'note-off', target: { kind: 'instrument', trackId: 'keys' }, noteId: 1, pitch: 72 },
    ],
  } })
  send({ type: 'register-asset', requestId: 5, generation: 0,
    asset: { version: 1, assetId: 'noise', frameCount: songFrames, sampleRateHz: 48_000, channelCount: 2 }, planes: [noise(), noise()] })
  send({ type: 'schedule-sources', requestId: 6, revision: 1, epoch: 1, events: [{
    version: 1, epoch: 1, sequence: 1, sourceNodeId: 'clip', assetId: 'noise', startFrame: 0, stopFrame: songFrames, sourceOffsetFrame: 0,
    sourceFrameCount: songFrames, gain: 1, fadeInStartFrame: 0, fadeInEndFrame: 0, fadeOutStartFrame: songFrames, fadeOutEndFrame: songFrames,
  }] })
  expect(messages).toContainEqual(expect.objectContaining({ type: 'schedule-installed', result: 'installed' }))
  expect(messages).toContainEqual(expect.objectContaining({ type: 'sources-scheduled', result: 'scheduled' }))

  const render = (blocks: number) => Array.from({ length: blocks }, () => {
    const left = new Float32Array(128)
    host.process([], [[left, new Float32Array(128)]])

    return Array.from(left)
  }).flat()

  return { host, messages, send, render, play: () => send({ type: 'transport', requestId: 9, epoch: 1, running: true, frame: 0 }) }
}

const playedBlocks = 100
const peak = (samples: readonly number[]) => samples.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0)
const firstDifference = (left: readonly number[], right: readonly number[]) => left.findIndex((sample, index) => sample !== right[index])

type Song = Awaited<ReturnType<typeof openSong>>

// Stands until the host copies the state for the start. Returns the blocks the core stood until then.
const standUntilStart = (song: Song) => {
  for (let blocks = 0; blocks < 400; blocks += 1) {
    expect(peak(song.render(1))).toBe(0)

    if (song.host.start !== null) return blocks + 1
  }

  throw new Error('The host prepared no start.')
}

// How many blocks the core had stood when the start that is ready was copied from it.
const startedAt = (song: Song) => song.host.start.savedAt / 128

// The same song on a host that never prepares, after the core rendered as many blocks: a spectral effect analyses on a grid of
// frames that goes on while the transport stands.
const plainPlay = async (stoodBlocks: number, beforePlay: (song: Song) => void = () => undefined, keysEffects: ProcessorOrder = []) => {
  const song = await openSong(keysEffects)
  song.host.saveStart = () => 0
  song.render(stoodBlocks)
  beforePlay(song)
  song.play()

  return song.render(playedBlocks)
}

test('a prepared Play is a plain Play without the silence before it', async () => {
  const song = await openSong()
  const stood = standUntilStart(song)
  expect(peak(song.render(200))).toBe(0)
  expect(song.host.start.rendered).toBe(latency)
  song.play()
  const prepared = song.render(playedBlocks - latency / 128)
  const plain = await plainPlay(stood)
  expect([peak(plain.slice(0, latency)) < 1e-9, peak(prepared.slice(0, 128)) > 0.001]).toEqual([true, true])
  expect(firstDifference(prepared, plain.slice(latency))).toBe(-1)
})

test('a Play while the start is still being rendered goes on from there', async () => {
  const song = await openSong()
  const stood = standUntilStart(song)
  song.render(8)
  const { rendered } = song.host.start
  expect(rendered).toBe(512)
  song.play()
  expect(firstDifference(song.render(playedBlocks - 4), (await plainPlay(stood)).slice(rendered))).toBe(-1)
})

test('any other message drops the prepared start and leaves nothing of it', async () => {
  // What the live note sounded like, on each song it was played on: prepared, then plain.
  const heard: number[][] = []

  const disturb = {
    tempo: (song: Song) => song.send({ type: 'tempo', bpm: 120 }),
    stop: (song: Song) => song.send({ type: 'transport', requestId: 8, epoch: 1, running: false, frame: 0 }),
    // A live note, with the song started under it.
    note: (song: Song) => {
      song.send({ type: 'instrument-events', requestId: 8, revision: 1, epoch: 1, sequence: 1, events: [
        { nodeId: 'keys', noteId: 9, sequence: 1, frame: 0, type: 'note-on', channel: 0, note: 60, value: 1 },
      ] })
      heard.push(song.render(20))
    },
  }

  for (const [name, change] of Object.entries(disturb)) {
    for (const aheadBlocks of [6, 100]) {
      const song = await openSong()
      const stood = standUntilStart(song)
      song.render(aheadBlocks)
      change(song)
      expect(song.host.start).toBe(null)
      song.play()
      expect([name, aheadBlocks, firstDifference(song.render(playedBlocks), await plainPlay(stood + aheadBlocks, change))]).toEqual([name, aheadBlocks, -1])
    }
  }

  expect(heard.length).toBe(4)
  expect(peak(heard[0])).toBeGreaterThan(0.01)
  expect([firstDifference(heard[0], heard[1]), firstDifference(heard[2], heard[3])]).toEqual([-1, -1])
})

test('a standing transport reports nothing of the start it prepares, and a diagnostics request leaves it', async () => {
  const song = await openSong()
  song.render(1)
  song.messages.length = 0
  song.render(200)
  song.send({ type: 'diagnostics' })
  expect(song.host.start.rendered).toBe(latency)
  expect(song.messages.map((message) => message.type)).toEqual(['transport-applied', 'health'])
  song.play()
  song.render(2)
  expect(song.messages.map((message) => message.type)).toEqual(['transport-applied', 'health', 'transport-position', 'transport-applied'])
})

// Preparing beside a standing graph that is not at rest yet, or again and again while the pages of the clips come in, takes more time
// than the audio thread has.
test('a start waits until a new graph is at rest and the clips of the song are there', async () => {
  const song = await openSong()
  expect(standUntilStart(song) * 128).toBeGreaterThanOrEqual(12_000)
  song.send({ type: 'transport', requestId: 8, epoch: 2, running: false, frame: 0 })
  song.send({ type: 'install-schedule', requestId: 9, schedule: {
    revision: 1, transportEpoch: 2, sampleRateHz: 48_000, bpm: 120, timeOrigin: { timelineSec: 0, frame: 0 }, events: [],
  } })
  song.render(200)
  expect(song.host.start).toBe(null)
  song.send({ type: 'replace-sources', requestId: 10, revision: 1, epoch: 2, ordinary: [], prepared: [] })
  expect(standUntilStart(song)).toBe(1)
})

// The memory of a dropped start is used again. What another graph needs there may be larger, smaller, more or fewer.
test('a start of a graph that took the place of another sounds like a plain Play', async () => {
  const orders = [echo, freeLfo, [...echo, ...freeLfo], []]

  const replaced = async (prepares: boolean) => {
    const song = await openSong(orders[0])
    const save = song.host.saveStart

    for (const [index, keysEffects] of orders.entries()) {
      song.host.saveStart = prepares ? save : () => 0
      song.render(700)
      expect(song.host.start === null).toBe(!prepares)

      if (index === 0) continue
      const revision = index + 1
      song.send({ type: 'prepare-graph', requestId: 20 * revision, snapshot: { ...graph, revision, nodes: graph.nodes.map((entry) => entry.id === 'keys' ? { ...entry, processorOrder: keysEffects } : entry) } })
      song.send({ type: 'publish-graph', requestId: 20 * revision + 1, revision })
      song.send({ type: 'install-schedule', requestId: 20 * revision + 2, schedule: {
        revision, transportEpoch: 1, sampleRateHz: 48_000, bpm: 120, timeOrigin: { timelineSec: 0, frame: 0 },
        events: [{ frame: 300, sequence: 2, type: 'note-on', target: { kind: 'instrument', trackId: 'keys' }, noteId: 1, pitch: 72, velocity: 0.8 }],
      } })
    }

    song.render(700)
    const stood = prepares ? song.host.start.savedAt : 0
    song.play()

    return { sound: song.render(playedBlocks), stood, prepared: prepares }
  }

  const prepared = await replaced(true)
  const plain = await replaced(false)
  expect(peak(prepared.sound)).toBeGreaterThan(0.01)
  expect(firstDifference(prepared.sound.slice(0, (playedBlocks * 128) - latency), plain.sound.slice(latency))).toBe(-1)
})

test('a free-running LFO is never more than a second behind, and a start stands ready all the time', async () => {
  const second = 48_000 / 128
  const song = await openSong(freeLfo)
  let stood = standUntilStart(song)
  const first = stood
  song.render(200)
  stood += 200
  const phases = new Set<number>()

  for (let block = 0; block < 3 * second; block += 1) {
    song.render(1)
    stood += 1
    expect(song.host.start.rendered).toBe(latency)
    expect(stood - startedAt(song)).toBeLessThan(second + 4 * latency / 128 + 5)
    phases.add(startedAt(song))
  }

  expect(phases.size).toBeGreaterThan(2)
  const last = startedAt(song)
  song.play()
  const prepared = song.render(playedBlocks - latency / 128)
  const plain = (await plainPlay(last, undefined, freeLfo)).slice(latency)
  expect(firstDifference(prepared, plain)).toBe(-1)
  // The LFO has moved since the first start, so that one sounds different.
  expect(firstDifference(prepared, (await plainPlay(first, undefined, freeLfo)).slice(latency))).not.toBe(-1)
})

test('a Play while a newer start is rendered takes the one that stands ready, and a message drops both', async () => {
  for (const disturbed of [false, true]) {
    const song = await openSong(freeLfo)
    const first = standUntilStart(song)
    let stood = first

    while (song.host.nextStart === null || song.host.nextStart.rendered === 0) {
      song.render(1)
      stood += 1
      expect(stood).toBeLessThan(1_000)
    }

    if (disturbed) {
      song.send({ type: 'tempo', bpm: 120 })
      expect([song.host.start, song.host.nextStart]).toEqual([null, null])
      song.play()
      expect(firstDifference(song.render(playedBlocks), await plainPlay(stood, undefined, freeLfo))).toBe(-1)
    } else {
      song.play()
      expect(song.host.nextStart).toBe(null)
      expect(firstDifference(song.render(playedBlocks - latency / 128), (await plainPlay(first, undefined, freeLfo)).slice(latency))).toBe(-1)
    }
  }
})

test('an LFO on the beat has the phase of the song, and a song without a free one is prepared once', async () => {
  const song = await openSong(syncedLfo)
  const stood = standUntilStart(song)
  song.render(1_000)
  expect(startedAt(song)).toBe(stood)
  song.play()
  const prepared = song.render(playedBlocks - latency / 128)
  expect(firstDifference(prepared, (await plainPlay(stood, undefined, syncedLfo)).slice(latency))).toBe(-1)
  expect(firstDifference(prepared, (await plainPlay(stood + 1_000, undefined, syncedLfo)).slice(latency))).toBe(-1)
})

// What a Pause does with the song that waits in the delay compensation. It could: play on for the length of the delay, click where
// it is cut, leave a hole in an effect's tail, come back at the next Play, stay cut from a song that only moves elsewhere while it
// plays, or change the start of a later Play.
const heldNoteBlock = 32

// The synth alone, so all that is heard waits 2,048 frames for the clip's effect.
const playKeys = async (keysEffects: ProcessorOrder = []) => {
  const song = await openSong(keysEffects)
  song.send({ type: 'replace-sources', requestId: 7, revision: 1, epoch: 1, ordinary: [], prepared: [] })
  const save = song.host.saveStart
  song.host.saveStart = () => 0
  song.play()
  const played = song.render(heldNoteBlock)
  expect(peak(played.slice(-512))).toBeGreaterThan(0.05)

  return { song, save, played }
}

const pauseSong = (song: Song, frame = heldNoteBlock * 128) => song.send({ type: 'transport', requestId: 10, epoch: 1, running: false, frame })
const steepest = (samples: readonly number[]) => samples.reduce((most, sample, index) => index === 0 ? 0 : Math.max(most, Math.abs(sample - (samples[index - 1] ?? 0))), 0)

const echo: ProcessorOrder = [{ ...effect, id: 'echo', instanceId: 34, kind: 'delay', kindId: 13, stateVersion: processorSchemaVersion('delay'),
  state: encodeDelayProcessorState({ ...createDefaultDelayParams(), syncLeft: false, syncRight: false, timeLeftMs: 5, timeRightMs: 5, feedback: 0.9, dryWet: 0.5 }) }]

test('a Pause is silent within 8 ms, without a click', async () => {
  const { song, played } = await playKeys()
  pauseSong(song)
  const after = song.render(40)
  expect(peak(after.slice(384))).toBe(0)
  expect(steepest([...played.slice(-1), ...after])).toBeLessThan(steepest(played.slice(-512)) * 1.5)
})

test('an effect rings on through a Pause without a hole', async () => {
  const { song, played } = await playKeys(echo)
  pauseSong(song)
  const after = song.render(40)
  const windows = Array.from({ length: 10 }, (_, index) => peak(after.slice(index * 480, (index + 1) * 480)))
  windows.reduce((previous, level) => {
    expect(level).toBeGreaterThan(0.001)
    expect(level).toBeLessThan(previous * 1.1)

    return level
  }, peak(played.slice(-480)))
})

test('what a Pause dropped does not come back at the next Play', async () => {
  const { song } = await playKeys()
  pauseSong(song, 20_000)
  song.render(4)
  song.send({ type: 'transport', requestId: 11, epoch: 1, running: true, frame: 20_000 })
  expect(peak(song.render(40))).toBeLessThan(1e-6)
})

test('a song that moves while it plays keeps what waits in the delay', async () => {
  const { song } = await playKeys()
  song.send({ type: 'transport', requestId: 10, epoch: 2, running: false, frame: 20_000 })
  song.render(4)
  song.send({ type: 'transport', requestId: 11, epoch: 2, running: true, frame: 20_000 })
  expect(peak(song.render(8))).toBeGreaterThan(0.05)
})

test('a start prepared after a Pause sounds like a plain Play', async () => {
  const { song, save } = await playKeys(echo)
  pauseSong(song, 0)
  song.host.saveStart = save
  song.render(600)
  const stood = startedAt(song)
  song.play()
  const plain = (await playKeys(echo)).song
  pauseSong(plain, 0)
  plain.render(stood - heldNoteBlock)
  plain.play()
  const prepared = song.render(40)
  expect(peak(prepared)).toBeGreaterThan(0.05)
  expect(firstDifference(prepared, plain.render(playedBlocks).slice(latency))).toBe(-1)
})

test('a Pause also drops the song that waits inside an effect', async () => {
  const song = await openSong()
  song.host.saveStart = () => 0
  song.play()
  expect(peak(song.render(heldNoteBlock).slice(-512))).toBeGreaterThan(0.05)
  pauseSong(song)
  expect(peak(song.render(40).slice(384))).toBeLessThan(1e-4)
})

test('a Play right after a Pause brings nothing of the song before it is due', async () => {
  const { song } = await playKeys()
  pauseSong(song, 0)
  song.render(20)
  song.play()
  expect(peak(song.render(18))).toBe(0)
  expect(peak(song.render(10))).toBeGreaterThan(0.05)
})

test('the first block of every Play reports where in the song the output stands', async () => {
  for (const prepared of [true, false]) {
    const song = await openSong()

    if (!prepared) song.host.saveStart = () => 0
    song.render(200)
    song.messages.length = 0
    song.play()
    const contextFrame = 1_000_000
    song.host.process([], [[new Float32Array(128), new Float32Array(128)]], contextFrame)
    const report = song.messages.find((message) => message.type === 'transport-position')
    expect(report).toMatchObject({ contextFrame: contextFrame + 128, frame: prepared ? latency + 128 : 128, latencyFrames: latency })
    song.messages.length = 0
    song.send({ type: 'transport', requestId: 12, epoch: 1, running: false, frame: 0 })
    song.render(1)
    song.play()
    song.render(1)
    expect(song.messages.filter((message) => message.type === 'transport-position').length).toBe(1)
  }
})
