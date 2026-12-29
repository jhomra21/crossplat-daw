import { normalizeCompressorParams, normalizeDelayParams, normalizeReverbParams, normalizeSaturatorParams, isOwnedProcessorKind, type AudioEffectKind, type CompressorParamsLite, type DelayParamsLite, type ReverbParamsLite, type SaturatorParamsLite } from '@daw-browser/shared'
import { scheduleAudioParamRamp } from '../audio-param-ramp'
import { compressorParamsMessage, ensureCompressorWorklet } from './compressor-worklet'
import { compressorWorklet, delayWorklet, reverbWorklet, saturatorWorklet, resolveWorkletModuleUrl } from '../worklet-manifest'
import type { StaticWorkletNodeChain } from './static-worklet-chain'
import { loadWorkletModule } from '../worklet-loader'
import { releaseWorkletNode, safeDisconnect } from '../safe-disconnect'

export type ReverbNodeChain = {
  enabled: boolean
  input: GainNode
  output: GainNode
  workletNode: AudioWorkletNode
  revision: number
}

export type CompressorNodeChain = {
  enabled: boolean
  state: 'active' | 'faulted' | 'closed'
  input: GainNode
  output: GainNode
  dryGain: GainNode
  processedGain: GainNode
  workletNode: AudioWorkletNode
  fault: Error | null
}

export type CompressorProcessorLifecyclePhase = 'registration' | 'construction' | 'runtime'

export class CompressorProcessorError extends Error {
  readonly processor = 'daw-compressor-processor'
  readonly phase: CompressorProcessorLifecyclePhase

  constructor(phase: CompressorProcessorLifecyclePhase, message: string, cause?: unknown) {
    super(message, { cause })
    this.name = 'CompressorProcessorError'
    this.phase = phase
  }
}

export type CompressorFaultTransition = {
  state: CompressorNodeChain['state']
  fault: Error | null
  dryGain: { gain: CompressorFaultAudioParam }
  processedGain: { gain: CompressorFaultAudioParam }
}

type CompressorFaultAudioParam = {
  value: number
  cancelScheduledValues: (time: number) => void
  setValueAtTime: (value: number, time: number) => void
  linearRampToValueAtTime: (value: number, endTime: number) => void
}

type GainTransitionNode = {
  gain: CompressorFaultAudioParam
}

export type GainTransitionScheduler = {
  schedule: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clear: (timer: ReturnType<typeof setTimeout>) => void
}

const defaultGainTransitionScheduler: GainTransitionScheduler = {
  // The bounded one-shot delay lets the fade-out render before disconnecting
  // the old graph. Callers retain the cancel function for lifecycle cleanup.
  schedule: (callback, delayMs) => setTimeout(callback, delayMs),
  clear: (timer) => clearTimeout(timer),
}

export const ROUTING_FADE_SEC = 0.005

export type GainTransitionOwner = {
  // Connects a path that led nowhere until now: there is nothing to fade out, so it does not wait.
  open: (connect: () => void) => void
  request: (reconnect: () => void, onSettled?: () => void) => void
  pending: () => boolean
  cancel: () => void
  dispose: () => void
}

export function createGainTransitionOwner(
  node: GainTransitionNode,
  getCurrentTime: () => number,
  scheduler: GainTransitionScheduler = defaultGainTransitionScheduler,
  fadeOutSec = ROUTING_FADE_SEC,
  fadeInSec = ROUTING_FADE_SEC,
): GainTransitionOwner {
  let disposed = false
  let transitionVersion = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  const invalidate = () => {
    transitionVersion += 1

    if (timer === undefined) return
    scheduler.clear(timer)
    timer = undefined
  }

  const cancel = () => {
    if (disposed) return
    invalidate()
    const currentTime = getCurrentTime()
    node.gain.cancelScheduledValues(currentTime)
    node.gain.setValueAtTime(1, currentTime)
  }

  return {
    open: (connect) => {
      if (disposed) return
      invalidate()
      const currentTime = getCurrentTime()
      node.gain.cancelScheduledValues(currentTime)
      node.gain.setValueAtTime(0, currentTime)
      connect()
      node.gain.linearRampToValueAtTime(1, currentTime + fadeInSec)
    },
    request: (reconnect, onSettled) => {
      if (disposed) return
      invalidate()
      const requestVersion = transitionVersion
      const currentTime = getCurrentTime()
      const fadeOutEnd = currentTime + fadeOutSec
      scheduleAudioParamRamp(node.gain, 0, currentTime, fadeOutSec)
      timer = scheduler.schedule(() => {
        timer = undefined

        if (disposed || transitionVersion !== requestVersion) return
        reconnect()
        const reconnectTime = Math.max(fadeOutEnd, getCurrentTime())
        node.gain.setValueAtTime(0, reconnectTime)
        node.gain.linearRampToValueAtTime(1, reconnectTime + fadeInSec)
        onSettled?.()
      }, fadeOutSec * 1000)
    },
    pending: () => timer !== undefined,
    cancel,
    dispose: () => {
      if (disposed) return
      disposed = true
      invalidate()
    },
  }
}

export function handleCompressorProcessorError(chain: CompressorFaultTransition, currentTime: number) {
  if (chain.state !== 'active') return
  chain.state = 'faulted'
  chain.fault = new Error('Compressor processor failed during runtime processing.')
  chain.dryGain.gain.cancelScheduledValues(currentTime)
  chain.processedGain.gain.cancelScheduledValues(currentTime)
  chain.dryGain.gain.setValueAtTime(chain.dryGain.gain.value, currentTime)
  chain.processedGain.gain.setValueAtTime(chain.processedGain.gain.value, currentTime)
  chain.dryGain.gain.linearRampToValueAtTime(1, currentTime + 0.01)
  chain.processedGain.gain.linearRampToValueAtTime(0, currentTime + 0.01)
}

// The worklet is both ends of the chain: a disabled saturator stays in the routing, so its bypass is a crossfade inside the processor.
export type SaturatorNodeChain = {
  enabled: boolean
  workletNode: AudioWorkletNode
  revision: number
}

// The worklet is both ends of the chain: a disabled delay stays in the routing and keeps hearing its input, so its bypass is a crossfade inside the processor.
export type DelayNodeChain = {
  enabled: boolean
  workletNode: AudioWorkletNode
  revision: number
  bpm: number
}

export type FxChainStageConfig = {
  id: string
  kind: AudioEffectKind | 'spectral'
  eqNodes?: BiquadFilterNode[]
  compressorChain?: CompressorNodeChain | null
  saturatorChain?: SaturatorNodeChain | null
  delayChain?: DelayNodeChain | null
  reverbChain?: ReverbNodeChain | null
  staticWorkletChain?: StaticWorkletNodeChain | null
}

export function disconnectAudioNodes(nodes: Array<AudioNode | null | undefined>) {
  for (const node of nodes) {
    safeDisconnect(node)
  }
}

type EffectWorkletState = {
  message: { type: 'configure'; version: 1; revision: number; state: object }
  parameters: Record<string, number>
}

// A worklet's state at construction: its processor renders it from the first quantum, where a posted message could
// arrive after sound has already passed.
const initialWorkletState = ({ message, parameters }: EffectWorkletState) => ({
  parameterData: parameters,
  processorOptions: { initial: message },
})

const writeWorkletState = (node: AudioWorkletNode, { message, parameters }: EffectWorkletState) => {
  node.port.postMessage(message)

  for (const [parameterId, value] of Object.entries(parameters)) {
    const parameter = node.parameters.get(parameterId)

    if (parameter) parameter.value = value
  }
}

const reverbWorkletState = (state: ReverbParamsLite, revision: number): EffectWorkletState => ({
  message: { type: 'configure', version: 1, revision, state },
  parameters: {
    'reverb.wet': state.wet,
    'reverb.decaySec': state.decaySec,
    'reverb.preDelayMs': state.preDelayMs,
    'reverb.reflections': state.reflections,
    'reverb.reflectionModAmountMs': state.reflectionModAmountMs,
    'reverb.reflectionModRateHz': state.reflectionModRateHz,
    'reverb.reflectionShape': state.reflectionShape,
    'reverb.diffuse': state.diffuse,
    'reverb.size': state.size,
    'reverb.diffusion': state.diffusion,
    'reverb.lowCutHz': state.lowCutHz,
    'reverb.highCutHz': state.highCutHz,
    'reverb.lowShelfHz': state.lowShelfHz,
    'reverb.highShelfHz': state.highShelfHz,
    'reverb.lowShelfDb': state.lowShelfDb,
    'reverb.highShelfDb': state.highShelfDb,
    'reverb.chorusAmountMs': state.chorusAmountMs,
    'reverb.chorusRateHz': state.chorusRateHz,
    'reverb.stereoWidth': state.stereoWidth,
  },
})

export async function createReverbNodeChain(
  ctx: BaseAudioContext,
  params: ReverbParamsLite,
): Promise<ReverbNodeChain> {
  await loadWorkletModule(ctx, resolveWorkletModuleUrl(reverbWorklet.modulePath))
  const normalized = normalizeReverbParams(params)

  return {
    enabled: normalized.enabled,
    input: ctx.createGain(),
    output: ctx.createGain(),
    workletNode: new AudioWorkletNode(ctx, reverbWorklet.processorName, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      ...initialWorkletState(reverbWorkletState(normalized, 0)),
    }),
    revision: 0,
  }
}

export function applyReverbNodeChainParams(
  chain: ReverbNodeChain,
  params: ReverbParamsLite,
) {
  const normalized = normalizeReverbParams(params)
  chain.enabled = normalized.enabled
  chain.revision += 1
  writeWorkletState(chain.workletNode, reverbWorkletState(normalized, chain.revision))
}

export function disconnectReverbChain(chain: ReverbNodeChain) {
  disconnectAudioNodes([chain.input, chain.output])
  releaseWorkletNode(chain.workletNode)
}

export async function createCompressorNodeChain(
  ctx: BaseAudioContext,
  params: CompressorParamsLite,
  onFault?: (code: string) => void,
): Promise<CompressorNodeChain> {
  const normalized = normalizeCompressorParams(params)

  try {
    await ensureCompressorWorklet(ctx)
  } catch (error) {
    throw new CompressorProcessorError('registration', 'Failed to register compressor processor.', error)
  }

  const input = ctx.createGain()
  const output = ctx.createGain()
  const dryGain = ctx.createGain()
  const processedGain = ctx.createGain()
  let workletNode: AudioWorkletNode

  try {
    workletNode = new AudioWorkletNode(ctx, compressorWorklet.processorName, {
      numberOfInputs: 2,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      processorOptions: { initial: compressorParamsMessage(normalized) },
    })
  } catch (error) {
    disconnectAudioNodes([input, output, dryGain, processedGain])
    throw new CompressorProcessorError('construction', 'Failed to construct compressor processor.', error)
  }

  const chain: CompressorNodeChain = {
    enabled: normalized.enabled,
    state: 'active',
    input,
    output,
    dryGain,
    processedGain,
    workletNode,
    fault: null,
  }

  try {
    input.connect(dryGain)
    dryGain.connect(output)
    input.connect(workletNode)
    workletNode.connect(processedGain)
    processedGain.connect(output)
    dryGain.gain.value = 0
    processedGain.gain.value = 1
    workletNode.onprocessorerror = () => {
      onFault?.('processor-error')
      handleCompressorProcessorError(chain, ctx.currentTime)
    }
  } catch (error) {
    disconnectCompressorChain(chain)
    throw new CompressorProcessorError('construction', 'Failed to connect compressor processor.', error)
  }

  return chain
}

export function applyCompressorNodeChainParams(chain: CompressorNodeChain, params: CompressorParamsLite) {
  const normalized = normalizeCompressorParams(params)
  chain.enabled = normalized.enabled
  chain.workletNode.port.postMessage(compressorParamsMessage(normalized))
}

export function disconnectCompressorChain(chain: CompressorNodeChain) {
  chain.state = 'closed'
  chain.workletNode.onprocessorerror = null
  disconnectAudioNodes([chain.input, chain.output, chain.dryGain, chain.processedGain])
  releaseWorkletNode(chain.workletNode)
}

const saturatorWorkletState = (state: SaturatorParamsLite, revision: number): EffectWorkletState => ({
  message: { type: 'configure', version: 1, revision, state },
  parameters: {
    'saturator.driveDb': state.driveDb,
    'saturator.outputDb': state.outputDb,
    'saturator.dryWet': state.dryWet,
    'saturator.colorFrequencyHz': state.colorFrequencyHz,
    'saturator.colorWidth': state.colorWidth,
    'saturator.colorLowDb': state.colorLowDb,
    'saturator.colorHighDb': state.colorHighDb,
    'saturator.bassThresholdDb': state.bassThresholdDb,
    'saturator.warpDepth': state.warpDepth,
    'saturator.warpPeriod': state.warpPeriod,
  },
})

export async function createSaturatorNodeChain(ctx: BaseAudioContext, params: SaturatorParamsLite): Promise<SaturatorNodeChain> {
  await loadWorkletModule(ctx, resolveWorkletModuleUrl(saturatorWorklet.modulePath))
  const normalized = normalizeSaturatorParams(params)

  return {
    enabled: normalized.enabled,
    workletNode: new AudioWorkletNode(ctx, saturatorWorklet.processorName, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      ...initialWorkletState(saturatorWorkletState(normalized, 0)),
    }),
    revision: 0,
  }
}

export function applySaturatorNodeChainParams(chain: SaturatorNodeChain, params: SaturatorParamsLite) {
  const normalized = normalizeSaturatorParams(params)
  chain.enabled = normalized.enabled
  chain.revision += 1
  writeWorkletState(chain.workletNode, saturatorWorkletState(normalized, chain.revision))
}

export function disconnectSaturatorChain(chain: SaturatorNodeChain) {
  releaseWorkletNode(chain.workletNode)
}

const delayWorkletState = (state: DelayParamsLite, revision: number): EffectWorkletState => ({
  message: { type: 'configure', version: 1, revision, state },
  parameters: {
    'delay.timeMs': state.timeLeftMs,
    'delay.timeRightMs': state.timeRightMs,
    'delay.offsetLeftPercent': state.offsetLeftPercent,
    'delay.offsetRightPercent': state.offsetRightPercent,
    'delay.feedback': state.feedback,
    'delay.dryWet': state.dryWet,
    'delay.filterHz': state.filterHz,
    'delay.filterWidth': state.filterWidth,
  },
})

export async function createDelayNodeChain(ctx: BaseAudioContext, params: DelayParamsLite, bpm: number): Promise<DelayNodeChain> {
  await loadWorkletModule(ctx, resolveWorkletModuleUrl(delayWorklet.modulePath))
  const normalized = normalizeDelayParams(params)
  const { parameterData, processorOptions } = initialWorkletState(delayWorkletState(normalized, 0))

  return {
    enabled: normalized.enabled,
    workletNode: new AudioWorkletNode(ctx, delayWorklet.processorName, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      parameterData,
      processorOptions: { ...processorOptions, tempoBpm: bpm },
    }),
    revision: 0,
    bpm,
  }
}

// A worklet knows no project tempo, so the one a synced time resolves against is posted to it.
export function setDelayChainTempo(chain: DelayNodeChain, bpm: number) {
  if (chain.bpm === bpm) return
  chain.workletNode.port.postMessage({ type: 'tempo', version: 1, bpm })
  chain.bpm = bpm
}

export function applyDelayNodeChainParams(chain: DelayNodeChain, params: DelayParamsLite) {
  const normalized = normalizeDelayParams(params)
  chain.enabled = normalized.enabled
  chain.revision += 1
  writeWorkletState(chain.workletNode, delayWorkletState(normalized, chain.revision))
}

export function disconnectDelayChain(chain: DelayNodeChain) {
  releaseWorkletNode(chain.workletNode)
}

export function connectFxChain(
  input: AudioNode,
  destination: AudioNode,
  config: {
    instances: FxChainStageConfig[]
  },
) {
  type FxStage = {
    connectInput: (source: AudioNode) => void
    outputs: AudioNode[]
  }

  const createStage = (stageConfig: FxChainStageConfig): FxStage | null => {
    const eqNodes = stageConfig.eqNodes ?? []
    const compressor = stageConfig.compressorChain?.enabled ? stageConfig.compressorChain : null
    // A disabled saturator stays in the chain on a dry output so it keeps hearing its input.
    const saturator = stageConfig.saturatorChain ?? null
    // A disabled delay stays in the chain on a dry output so it keeps hearing its input.
    const delay = stageConfig.delayChain ?? null
    const reverb = stageConfig.reverbChain?.enabled ? stageConfig.reverbChain : null
    const staticWorklet = stageConfig.staticWorkletChain?.state === 'active' ? stageConfig.staticWorkletChain : null

    if (stageConfig.kind === 'eq') {
      if (eqNodes.length === 0) return null
      disconnectAudioNodes(eqNodes)

      for (let index = 0; index < eqNodes.length; index++) {
        if (index < eqNodes.length - 1) eqNodes[index].connect(eqNodes[index + 1])
      }

      return {
        connectInput: (source) => source.connect(eqNodes[0]),
        outputs: [eqNodes[eqNodes.length - 1]],
      }
    }

    if (isOwnedProcessorKind(stageConfig.kind)) {
      if (!staticWorklet) return null
      disconnectAudioNodes([staticWorklet.node])

      return {
        connectInput: (source) => source.connect(staticWorklet.node),
        outputs: [staticWorklet.node],
      }
    }

    if (stageConfig.kind === 'compressor') {
      if (!compressor) return null
      disconnectAudioNodes([compressor.input, compressor.output])
      compressor.input.connect(compressor.dryGain)
      compressor.input.connect(compressor.workletNode)
      compressor.output.disconnect()

      return {
        connectInput: (source) => source.connect(compressor.input),
        outputs: [compressor.output],
      }
    }

    if (stageConfig.kind === 'saturator') {
      if (!saturator) return null
      disconnectAudioNodes([saturator.workletNode])

      return {
        connectInput: (source) => source.connect(saturator.workletNode),
        outputs: [saturator.workletNode],
      }
    }

    if (stageConfig.kind === 'delay') {
      if (!delay) return null
      disconnectAudioNodes([delay.workletNode])

      return {
        connectInput: (source) => source.connect(delay.workletNode),
        outputs: [delay.workletNode],
      }
    }

    if (stageConfig.kind === 'reverb') {
      if (!reverb) return null
      disconnectAudioNodes([reverb.input, reverb.workletNode, reverb.output])
      reverb.input.connect(reverb.workletNode)
      reverb.workletNode.connect(reverb.output)

      return {
        connectInput: (source) => source.connect(reverb.input),
        outputs: [reverb.output],
      }
    }

    throw new Error(`Unsupported audio effect kind "${stageConfig.kind}".`)
  }

  input.disconnect()

  const stages = config.instances.flatMap((stageConfig) => {
    const stage = createStage(stageConfig)

    return stage ? [stage] : []
  })

  if (stages.length === 0) {
    input.connect(destination)

    return
  }

  stages[0].connectInput(input)

  for (let index = 0; index < stages.length; index++) {
    const nextStage = stages[index + 1]

    for (const output of stages[index].outputs) {
      if (nextStage) nextStage.connectInput(output)
      else output.connect(destination)
    }
  }
}
