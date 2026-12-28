import { AUDIO_EFFECT_CONTRACTS, type CompressorParams, type EqParams } from '@daw-browser/shared'
import type { AutomationAudioBinding } from '../src/automation'
import { createLiveWorkletBudget } from '../src/effects/live-worklet-budget'
import { createLiveMixerRuntime } from '../src/live-mixer-runtime'
import { createMasterFxRuntime } from '../src/master-fx-runtime'
import type { AudioEffectRuntimeInstance } from '../src/effects/runtime-instance'

// Fake audio objects for the live and master effect-runtime tests. A worklet port records what was posted to it, so a
// test reads what the "node" holds instead of what the runtime believes it installed.

type PostedMessage = { type: string; params?: { thresholdDb: number }; bpm?: number; state?: { enabled?: boolean } }

type ConnectionTarget = AudioNode | AudioParam

type GraphNode = ConnectionTarget | FakeWorkletNode

type FakeWorkletPort = {
  postMessage: (message: PostedMessage) => void
  close: () => void
  onmessage: ((event: MessageEvent) => void) | null
}

export const captureFxTransitions = () => {
  const originalSet = globalThis.setTimeout
  const originalClear = globalThis.clearTimeout
  const pending = new Map<ReturnType<typeof setTimeout>, () => void>()
  const all: Array<() => void> = []

  const scheduler = {
    schedule: (callback: () => void) => {
      const handle = originalSet(() => {}, 60_000)
      pending.set(handle, callback)
      all.push(callback)

      return handle
    },
    clear: (handle: ReturnType<typeof setTimeout>) => {
      pending.delete(handle)
      originalClear(handle)
    },
  }

  return {
    pending,
    all,
    run: () => {
      const entry = pending.entries().next().value

      if (!entry) throw new Error('No captured reconnect.')
      pending.delete(entry[0])
      originalClear(entry[0])
      entry[1]()
    },
    restore: () => {
      for (const handle of pending.keys()) originalClear(handle)
      pending.clear()
    },
    scheduler,
  }
}

let gainRampCount = 0
let failNextConnection = false
let failRampValue: number | undefined

type QueuedEvent = ['set' | 'ramp', number, number]

const queued = new WeakMap<AutomationAudioBinding['param'], () => QueuedEvent[]>()

// The timed events still queued on a fake parameter, as [kind, value, time].
export const queuedEvents = (param: AutomationAudioBinding['param']) => queued.get(param)?.()

const createParam = (value = 0) => {
  let events: QueuedEvent[] = []

  const param = {
    get value() { return value },
    set value(next: number) { value = next },
    cancelScheduledValues: (time: number) => {
      events = events.filter((event) => event[2] < time)
    },
    setValueAtTime: (next: number, time: number) => {
      events.push(['set', next, time])
      value = next
    },
    linearRampToValueAtTime: (target: number, endTime: number) => {
      gainRampCount += 1

      if (failRampValue === target) {
        failRampValue = undefined
        throw new Error(`Audio ramp to ${target} failed.`)
      }

      events.push(['ramp', target, endTime])
      value = target
    },
    setTargetAtTime: () => {},
  }

  queued.set(param, () => [...events])

  return param
}

const connections: Array<{ source: GraphNode; target: GraphNode; input: number }> = []
const gainNodes = new Map<GraphNode, { value: number }>()
const filterNodes = new Set<GraphNode>()

const createNode = () => {
  const node = Object.create(null)

  return Object.assign(node, {
    connect: (target: ConnectionTarget, _output = 0, input = 0) => {
      if (failNextConnection) {
        failNextConnection = false
        throw new Error('Audio connection failed.')
      }

      connections.push({ source: node, target, input })
    },
    disconnect: (target?: ConnectionTarget) => {
      for (let index = connections.length - 1; index >= 0; index -= 1) {
        const connection = connections[index]

        if (connection?.source === node && (!target || connection.target === target)) connections.splice(index, 1)
      }
    },
  })
}

const createGain = () => {
  const node = Object.assign(createNode(), { gain: createParam(1) })
  gainNodes.set(node, node.gain)

  return node
}

const createStereoPanner = () => Object.assign(createNode(), { pan: createParam(0) })

const createBiquad = () => Object.assign(createNode(), {
  type: 'peaking',
  frequency: createParam(),
  Q: createParam(),
  gain: createParam(),
})

const WORKLET_PARAMETER_IDS = [
  'gate.thresholdDb', 'gate.ratio',
  'limiter.gainDb', 'limiter.ceiling', 'limiter.release', 'limiter.link',
  ...['timeMs', 'timeRightMs', 'offsetLeftPercent', 'offsetRightPercent', 'feedback', 'dryWet', 'filterHz', 'filterWidth'].map((id) => `delay.${id}`),
  ...['driveDb', 'outputDb', 'dryWet', 'colorFrequencyHz', 'colorWidth', 'colorLowDb', 'colorHighDb', 'bassThresholdDb', 'warpDepth', 'warpPeriod'].map((id) => `saturator.${id}`),
  ...['wet', 'decaySec', 'preDelayMs', 'reflections', 'reflectionModAmountMs', 'reflectionModRateHz', 'reflectionShape', 'diffuse', 'size', 'diffusion', 'lowCutHz', 'highCutHz', 'lowShelfHz', 'highShelfHz', 'lowShelfDb', 'highShelfDb', 'chorusAmountMs', 'chorusRateHz', 'stereoWidth'].map((id) => `reverb.${id}`),
]

class FakeWorkletNode {
  readonly posted: PostedMessage[] = []
  closed = false
  closeCalls = 0
  readonly parameters = new Map(WORKLET_PARAMETER_IDS.map((id) => [id, createParam()]))
  readonly port: FakeWorkletPort = {
    postMessage: (message: PostedMessage) => {
      if (failNextTempoPost && message.type === 'tempo') {
        failNextTempoPost = false
        throw new Error('Worklet tempo post failed.')
      }

      if (failNextParamsPost && message.type === 'params') {
        failNextParamsPost = false
        throw new Error('Worklet parameter post failed.')
      }

      if (failNextConfigurePost && message.type === 'configure') {
        failNextConfigurePost = false
        throw new Error('Worklet configure post failed.')
      }

      this.posted.push(message)
    },
    close: () => {
      this.closeCalls += 1
      this.closed = true
    },
    onmessage: null,
  }
  onprocessorerror: (() => void) | null = null
  connect = (target: ConnectionTarget, _output = 0, input = 0) => {
    if (failNextConnection) {
      failNextConnection = false
      throw new Error('Audio connection failed.')
    }

    connections.push({ source: this, target, input })
  }
  disconnect = (target?: ConnectionTarget) => {
    for (let index = connections.length - 1; index >= 0; index -= 1) {
      const connection = connections[index]

      if (connection?.source === this && (!target || connection.target === target)) connections.splice(index, 1)
    }
  }
  constructor(_context: BaseAudioContext, readonly processorName: string, options: AudioWorkletNodeOptions = {}) {
    if (failNextConstruction) {
      failNextConstruction = false
      throw new Error('Worklet node construction failed.')
    }

    // What the processor is constructed with counts as posted: it holds it before its first quantum.
    if (options.processorOptions?.initial) this.posted.push(options.processorOptions.initial)

    for (const [id, value] of Object.entries(options.parameterData ?? {})) {
      const parameter = this.parameters.get(id)

      if (parameter) parameter.value = value
    }

    created.push(this)
  }
}

const created: FakeWorkletNode[] = []
let failNextParamsPost = false
let failNextTempoPost = false
let failNextConfigurePost = false
let failNextConstruction = false

// Every way a signal can go from one node to another right now, as the effects it passes in order. A gain at zero lets
// nothing through, and a second worklet input is a sidechain, which is listened to but not heard.
const audibleRoutes = (source: GraphNode, destination: GraphNode): string[][] => {
  const routes = new Map<string, string[]>()

  const visit = (node: GraphNode, passed: string[], seen: ReadonlySet<GraphNode>) => {
    if (node === destination) {
      routes.set(passed.join('>'), passed)

      return
    }

    if (gainNodes.get(node)?.value === 0) return
    const effect = node instanceof FakeWorkletNode ? node.processorName.replace(/^daw-|-processor$/g, '') : filterNodes.has(node) ? 'eq' : undefined
    const through = effect && passed.at(-1) !== effect ? [...passed, effect] : passed

    for (const connection of connections) {
      if (connection.source !== node || connection.input !== 0 || seen.has(connection.target)) continue
      visit(connection.target, through, new Set([...seen, connection.target]))
    }
  }

  visit(source, [], new Set([source]))

  return [...routes.values()]
}

export const createFxTestAudio = () => {
  gainRampCount = 0
  created.length = 0
  connections.length = 0
  gainNodes.clear()
  filterNodes.clear()
  failNextParamsPost = false
  failNextTempoPost = false
  failNextConfigurePost = false
  failNextConstruction = false
  failNextConnection = false
  failRampValue = undefined
  const original = Object.getOwnPropertyDescriptor(globalThis, 'AudioWorkletNode')
  Object.defineProperty(globalThis, 'AudioWorkletNode', { configurable: true, value: FakeWorkletNode })
  let failNextModuleLoad = false
  let moduleGate: Promise<void> | undefined
  const scheduledSources: Array<{ onended: (() => void) | null; stopAt?: number }> = []
  const biquads: ReturnType<typeof createBiquad>[] = []
  const delays: Array<ConnectionTarget & { delayTime: ReturnType<typeof createParam> }> = []

  const context = Object.assign(Object.create(null), {
    currentTime: 0,
    sampleRate: 48_000,
    destination: Object.assign(createNode(), { maxChannelCount: 2 }),
    audioWorklet: {
      addModule: async () => {
        await moduleGate

        if (!failNextModuleLoad) return
        failNextModuleLoad = false
        throw new Error('Worklet module failed to load.')
      },
    },
    createGain,
    createStereoPanner,
    // Ends only when advanceTo reaches its stop time.
    createConstantSource: () => {
      const source = Object.assign(createNode(), {
        offset: { value: 1 },
        onended: null,
        stopAt: undefined,
        start: () => {},
        stop: (when = 0) => { source.stopAt = when },
      })

      scheduledSources.push(source)

      return source
    },
    createDelay: () => {
      const delay = Object.assign(createNode(), { delayTime: createParam() })
      delays.push(delay)

      return delay
    },
    createChannelSplitter: createNode,
    createChannelMerger: createNode,
    createBiquadFilter: () => {
      const filter = createBiquad()
      biquads.push(filter)
      filterNodes.add(filter)

      return filter
    },
  })

  return {
    context,
    masterInput: createGain(),
    connections: () => [...connections],
    routes: audibleRoutes,
    // Moves the audio clock and ends every source scheduled to stop by then.
    advanceTo: (time: number) => {
      context.currentTime = time

      for (const source of scheduledSources) {
        if (source.stopAt === undefined || source.stopAt > time) continue
        source.stopAt = undefined
        source.onended?.()
      }
    },
    scheduledSourceCount: () => scheduledSources.filter((source) => source.stopAt !== undefined && source.onended).length,
    // Worklet modules asked for from now on finish loading only after the returned function is called.
    holdModuleLoads: () => {
      const gate = Promise.withResolvers<void>()
      moduleGate = gate.promise

      return async () => {
        moduleGate = undefined
        gate.resolve()
        await Bun.sleep(0)
      }
    },
    gainRampCount: () => gainRampCount,
    workletNode: (index: number) => created[index],
    biquads,
    delays,
    failNextModuleLoad: () => { failNextModuleLoad = true },
    // The next parameter message to a worklet throws after the runtime decided to send it: a write that may not have landed.
    failNextParamsPost: () => { failNextParamsPost = true },
    failNextConfigurePost: () => { failNextConfigurePost = true },
    failNextConstruction: () => { failNextConstruction = true },
    // The next tempo message to a delay worklet throws: the write that tells a synced delay the project tempo.
    failNextTempoPost: () => { failNextTempoPost = true },
    // Whether the most recent delay worklet was last configured on (a delay worklet keeps its parameters when it is disabled).
    delayEnabled: () => created.findLast((node) => node.parameters.has('delay.timeMs'))?.posted.findLast((message) => message.type === 'configure')?.state?.enabled,
    // The same for a saturator worklet: disabled, it stays in the routing and crossfades to dry inside the processor.
    saturatorEnabled: () => created.findLast((node) => node.parameters.has('saturator.driveDb'))?.posted.findLast((message) => message.type === 'configure')?.state?.enabled,
    delayNode: () => created.findLast((node) => node.parameters.has('delay.timeMs')),
    // The tempo each delay worklet was last told.
    delayTempos: () => created.flatMap((node) => node.parameters.has('delay.timeMs') ? [node.posted.findLast((message) => message.type === 'tempo')?.bpm] : []),
    failNextConnection: () => { failNextConnection = true },
    failNextRampToValue: (value: number) => { failRampValue = value },
    failNextParameterWrite: (parameter: { value?: number } | undefined) => failNextWrite(parameter),
    // Worklet nodes (compressor or reverb) that were built and not yet released.
    liveWorkletCount: () => created.filter((node) => !node.closed).length,
    workletCloseCount: () => created.reduce((total, node) => total + node.closeCalls, 0),
    workletCloseCounts: () => created.map((node) => node.closeCalls),
    // The most recently built reverb worklet's parameter.
    reverbParameter: (id: string) => created.findLast((node) => node.parameters.has(id))?.parameters.get(id),
    workletParameter: (id: string) => created.findLast((node) => node.parameters.has(id))?.parameters.get(id),
    // The threshold the most recent compressor worklet was last told to use.
    compressorThreshold: (index = 0) => created[index]?.posted.findLast((message) => message.type === 'params')?.params?.thresholdDb,
    compressorNodeCount: () => created.length,
    postedCount: () => created.reduce((total, node) => total + node.posted.length, 0),
    faultCompressor: (index = 0) => created[index]?.onprocessorerror?.(),
    restore: () => {
      if (original) Object.defineProperty(globalThis, 'AudioWorkletNode', original)
      else Reflect.deleteProperty(globalThis, 'AudioWorkletNode')
    },
  }
}

// Track nodes exist only for a monitored track. Returns the node the monitored signal enters them through.
export const monitorTrack = (runtime: ReturnType<typeof createLiveMixerRuntime>, context: AudioContext, trackId: string) => {
  const source = context.createGain()
  runtime.connectRecordingMonitor(trackId, source)

  return source
}

// Track effects are built only for a monitored track, so every track a test mixes is monitored first.
export const monitorMixedTracks = (runtime: ReturnType<typeof createLiveMixerRuntime>, context: AudioContext) => ({
  ...runtime,
  updateTrackGains: (tracks: Parameters<typeof runtime.updateTrackGains>[0]) => {
    for (const { id } of tracks) if (!runtime.getTrackOutput(id)) runtime.connectRecordingMonitor(id, context.createGain())
    runtime.updateTrackGains(tracks)
  },
})

export const createFxTransitionHarness = (
  owner: 'track' | 'master',
  onGraphLatencyChange: () => void = () => {},
) => {
  const timers = captureFxTransitions()
  const audio = createFxTestAudio()
  let hasContext = true
  const budget = createLiveWorkletBudget(8)

  const track = createLiveMixerRuntime({
    ensureAudio: () => {},
    getAudioContext: () => hasContext ? audio.context : null,
    getMasterInput: () => audio.masterInput,
    getDestination: () => null,
    disposeSynthTrack: () => {},
    getMasterFx: () => ({}),
    getFaultGeneration: () => 0,
    workletBudget: budget,
    transitionScheduler: timers.scheduler,
    onGraphLatencyChange,
  })

  const master = createMasterFxRuntime({
    getFaultGeneration: () => 0,
    workletBudget: budget,
    transitionScheduler: timers.scheduler,
  })

  const mixer = monitorMixedTracks(track, audio.context)

  if (owner === 'track') mixer.updateTrackGains([{ id: 't', name: 't', volume: 1, clips: [] }])
  else void master.applyPending(audio.context, audio.masterInput, audio.context.destination)

  return {
    timers,
    audio,
    track: mixer,
    master,
    setContext: (value: boolean) => { hasContext = value },
    set: async (instances: AudioEffectRuntimeInstance[]) => owner === 'track'
      ? { disposition: await track.setTrackFxInstances('t', instances) }
      : master.setFxInstances(
        hasContext ? audio.context : null,
        hasContext ? audio.masterInput : null,
        audio.context.destination,
        instances,
      ),
    close: () => {
      track.clear()
      master.close()
      timers.restore()
      audio.restore()
    },
  }
}

// Counts the entries that walk the whole apply path: the equal-skip must happen before one.
export const createCountingBudget = (refuseCommit = false) => {
  const budget = createLiveWorkletBudget()
  let begins = 0

  return {
    budget: {
      ...budget,
      begin: (owner: string, count: number) => { begins += 1;

 return budget.begin(owner, count) },
      commit: (...args: Parameters<typeof budget.commit>) => !refuseCommit && budget.commit(...args),
    },
    begins: () => begins,
    refuseCommits: (refuse: boolean) => { refuseCommit = refuse },
  }
}

export const compressorInstance = (thresholdDb: number, id = 'compressor-1', enabled = true): AudioEffectRuntimeInstance => {
  const params: CompressorParams = { ...AUDIO_EFFECT_CONTRACTS.compressor.createDefaultParams(), enabled, thresholdDb }

  return { id, kind: 'compressor', params }
}

export const reverbInstance = (enabled: boolean, wet: number, stereoWidth = 1, id = 'reverb-1'): AudioEffectRuntimeInstance => ({
  id,
  kind: 'reverb',
  params: { ...AUDIO_EFFECT_CONTRACTS.reverb.createDefaultParams(), enabled, wet, stereoWidth },
})

export const saturatorInstance = (driveDb: number, id = 'saturator-1'): AudioEffectRuntimeInstance => ({
  id,
  kind: 'saturator',
  params: { ...AUDIO_EFFECT_CONTRACTS.saturator.createDefaultParams(), enabled: true, driveDb },
})

export const delayInstance = (timeMs: number, feedback: number, id = 'delay-1'): AudioEffectRuntimeInstance => ({
  id,
  kind: 'delay',
  params: { ...AUDIO_EFFECT_CONTRACTS.delay.createDefaultParams(), enabled: true, syncLeft: false, timeLeftMs: timeMs, feedback },
})

export const syncedDelayInstance = (id = 'delay-1'): AudioEffectRuntimeInstance => ({
  id,
  kind: 'delay',
  params: { ...AUDIO_EFFECT_CONTRACTS.delay.createDefaultParams(), enabled: true, syncLeft: true, divisionLeft: '1/8' },
})

export const staticGateInstance = (thresholdDb: number, ratio: number, id = 'gate-1'): AudioEffectRuntimeInstance => {
  const defaults = AUDIO_EFFECT_CONTRACTS.gate.createDefaultParams()

  return {
    id,
    kind: 'gate',
    params: { ...defaults, state: { ...defaults.state, enabled: true, thresholdDb, ratio } },
  }
}

// The second default band is a peaking filter, so its gain is a parameter edit that keeps the node topology.
export const eqInstance = (gainDb: number, id = 'eq-1'): AudioEffectRuntimeInstance => {
  const defaults = AUDIO_EFFECT_CONTRACTS.eq.createDefaultParams()
  const params: EqParams = { ...defaults, bands: defaults.bands.map((band, index) => index === 1 ? { ...band, gainDb } : band) }

  return { id, kind: 'eq', params }
}

export const heldEqGain = (audio: ReturnType<typeof createFxTestAudio>) => audio.biquads[1]?.gain.value

// The next assignment to the parameter's value throws.
const failNextWrite = (parameter: { value?: number } | undefined) => {
  if (!parameter) throw new Error('No parameter to fail.')
  let value = parameter.value
  let fail = true
  Object.defineProperty(parameter, 'value', {
    get: () => value,
    set: (next: number) => {
      if (fail) {
        fail = false
        throw new Error('Audio parameter write failed.')
      }

      value = next
    },
  })
}

// Effects whose parameter edit is several node writes. `arm` makes a later write of the edit throw after earlier ones
// landed; `read` is the node value an earlier write moves, `before` and `after` the values it holds for each instance.
export const partialWriteCases = (
  audio: ReturnType<typeof createFxTestAudio>,
  parameter: (parameterId: string, instanceId: string) => { value?: number } | undefined,
) => [
  {
    name: 'delay',
    before: delayInstance(100, 0.2),
    after: delayInstance(500, 0.8),
    arm: () => failNextWrite(parameter('delay.feedback', 'delay-1')),
    read: () => parameter('delay.timeMs', 'delay-1')?.value,
    heldBefore: 100,
    heldAfter: 500,
  },
  {
    name: 'saturator',
    before: saturatorInstance(0),
    after: saturatorInstance(6),
    arm: () => failNextWrite(parameter('saturator.colorWidth', 'saturator-1')),
    read: () => parameter('saturator.driveDb', 'saturator-1')?.value,
    heldBefore: 0,
    heldAfter: 6,
  },
  {
    name: 'reverb',
    before: reverbInstance(true, 0.2),
    after: reverbInstance(true, 0.8, 0.5),
    arm: () => failNextWrite(audio.reverbParameter('reverb.stereoWidth')),
    read: () => audio.reverbParameter('reverb.wet')?.value,
    heldBefore: 0.2,
    heldAfter: 0.8,
  },
  {
    name: 'eq',
    before: eqInstance(0),
    after: eqInstance(6),
    arm: () => failNextWrite(audio.biquads[2]?.gain),
    read: () => heldEqGain(audio),
    heldBefore: 0,
    heldAfter: 6,
  },
]
