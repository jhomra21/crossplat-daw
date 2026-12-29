import { DEFAULT_BPM } from '@daw-browser/timeline-core/project-defaults'
import { assertDefined, isSidechainCapableKind, type AutomationEnvelope } from '@daw-browser/shared'
import { connectFxChain, createGainTransitionOwner, disconnectAudioNodes, type GainTransitionOwner, type GainTransitionScheduler } from './effects/chain'
import { applyLiveMixerGraph, clearLiveMixerEdges, disconnectEdgeNodes, removeLiveMixerEdgesForNodes, type LiveMixerEdgeRuntime } from './mixer/apply-live-routing'
import { createMixerChannels } from './mixer/channels'
import { resolveMixerGraph } from './mixer/resolve-routing'
import { resolveMixerTiming } from './mixer/resolve-timing'
import type { MixerTrackFx, ResolveMixerGraphOptions, ResolvedMixerGraph } from './mixer/types'
import type { ExternalSidechainRoute, Track } from '@daw-browser/timeline-core/types'
import type { AutomationAudioBinding } from './automation'
import { forgetAudioParamValue, rampAudioParam } from './audio-param-ramp'
import { normalizeAudioEffectRuntimeInstances, type AudioEffectRuntimeInstance } from './effects/runtime-instance'
import { createCueBus } from './mixer/cue-routing'
import type { StaticWorkletNodeChain } from './effects/static-worklet-chain'
import { observeResource, type ResourceObserver } from './runtime-diagnostics'
import { countStaticWorklets, type LiveWorkletBudget } from './effects/live-worklet-budget'
import { getEffectChainTiming } from './effects/timing'
import { createRingOut } from './ring-out'
import { createChainAdmission } from './chain-admission'
import type { EngineDisposition } from './engine-disposition'
import { createEffectChainTransaction, type ChainCommit } from './effect-chain-transaction'
import { createChainInstanceState, type ChainInstanceState } from './chain-instance-state'
import { createSilentSource } from './audio-clock-alarm'
import { safeDisconnect } from './safe-disconnect'

export const sidechainRouteIdentity = (targetTrackId: string, effectInstanceId: string) => (
  JSON.stringify([targetTrackId, effectInstanceId])
)

export const findExternalSidechainTarget = (
  instances: readonly AudioEffectRuntimeInstance[] | undefined,
  effectInstanceId: string,
) => {
  const instance = instances?.find((candidate) => candidate.id === effectInstanceId)

  return instance && isSidechainCapableKind(instance.kind)
    ? instance
    : undefined
}

type RuntimeTrack = Track<AudioBuffer | null>

type MasterMixerFx = Pick<ResolveMixerGraphOptions, 'masterFxInstances' | 'masterVolume'>

export function resolveLiveMixerGraph(
  tracks: readonly RuntimeTrack[],
  trackFx: Record<string, MixerTrackFx>,
  masterFx: MasterMixerFx = {},
): ResolvedMixerGraph {
  return resolveMixerGraph({
    channels: createMixerChannels(tracks),
    sourceChannelCounts: Object.fromEntries(tracks.map((track) => [
      track.id,
      track.clips.flatMap((clip) => clip.buffer
        ? [clip.buffer.numberOfChannels]
        : clip.sourceChannelCount !== undefined ? [clip.sourceChannelCount] : []),
    ])),
    trackFx,
    ...masterFx,
  })
}

type TrackNodeGroup = {
  // Where sound enters the track and where pre-FX sends tap it. A chain rebuild rewires only what follows fxInput.
  input: GainNode
  fxInput: GainNode
  postFx: GainNode
  mute: GainNode
  gain: GainNode
  pan: {
    splitter: ChannelSplitterNode
    left: GainNode
    right: GainNode
    merger: ChannelMergerNode
  }
  output: GainNode
}

type LiveMixerRuntimeOptions = {
  ensureAudio: () => void
  getAudioContext: () => AudioContext | null
  getMasterInput: () => GainNode | null
  getDestination: () => AudioDestinationNode | null
  disposeSynthTrack: (trackId: string) => void
  getMasterFx: () => MasterMixerFx
  // Whether the mixer sounds may have changed: a monitor came or went, or the path of the last one rang out.
  onSoundingChange?: () => void
  onTrackNodesBuilt?: (trackId: string) => void
  workletBudget: LiveWorkletBudget
  getFaultGeneration: () => number
  transitionScheduler?: GainTransitionScheduler
  onGraphLatencyChange?: (frames: number | null) => void
  onWorkletFault?: (generation: number, kind: 'compressor' | 'owned-processor', code: string, context: string) => void
  resourceObserver?: ResourceObserver
}

// A request that joins work is 'joined' only when that work installed; any other outcome is the joined request's too.
const joinedDisposition = (underlying: EngineDisposition): EngineDisposition => underlying === 'applied' ? 'joined' : underlying

// Playback and metering run in the portable or native core, so the Web Audio track graph only carries the recording
// monitor. It is built for the monitored tracks and what they route into, and released when monitoring ends; effect
// chains asked for meanwhile are kept and installed when a track's nodes are built.
export function createLiveMixerRuntime(options: LiveMixerRuntimeOptions) {
  const inputs = new Map<string, GainNode>()
  const fxInputs = new Map<string, GainNode>()
  const postFxOutputs = new Map<string, GainNode>()
  const muteGains = new Map<string, GainNode>()
  const gains = new Map<string, GainNode>()
  const pans = new Map<string, TrackNodeGroup['pan']>()
  const outputs = new Map<string, GainNode>()
  const trackNodeReleases = new Map<string, Array<() => void>>()
  const routingTransitionOwners = new Map<string, GainTransitionOwner>()
  const edgeRuntimes = new Map<string, LiveMixerEdgeRuntime>()
  const sidechainEdges = new Map<string, LiveMixerEdgeRuntime>()
  const cueEdges = new Map<string, LiveMixerEdgeRuntime>()
  let sidechainRoutes: ExternalSidechainRoute[] = []
  let cueTrackIds = new Set<string>()
  let cueDestination: AudioNode | null = null
  let cueBus: GainNode | null = null
  const trackFxInstances = new Map<string, AudioEffectRuntimeInstance[]>()
  const trackChainInstances = new Map<string, AudioEffectRuntimeInstance[]>()
  const chainAdmissions = new Map<string, ReturnType<typeof createChainAdmission<EngineDisposition>>>()
  const trackFxInstanceRevisions = new Map<string, number>()
  let lastRevision = 0

  // Never reused, so work begun for a track that was removed cannot pass for that of a track added back under its id.
  const bumpRevision = (trackId: string) => {
    lastRevision += 1
    trackFxInstanceRevisions.set(trackId, lastRevision)

    return lastRevision
  }

  // Tracks with nodes whose chain is still being installed: fxInput leads nowhere, so nothing passes without its effects.
  const waitingForChain = new Set<string>()
  const trackFx = new Map<string, MixerTrackFx>()

  const admissionFor = (trackId: string) => {
    const held = chainAdmissions.get(trackId)

    if (held) return held
    const created = createChainAdmission<EngineDisposition>(joinedDisposition)
    chainAdmissions.set(trackId, created)

    return created
  }

  const chainStates = new Map<string, ChainInstanceState>()
  let currentBpm = DEFAULT_BPM
  let currentTracks: RuntimeTrack[] = []
  // One entry per connected monitor, so a handle that outlived its track or the project can only release itself.
  const monitors = new Set<{ trackId: string }>()
  let mixedTrackIds = new Set<string>()
  const unfinishedGraphPublications = new Set<string>()
  const appliedStaticGains = new Map<string, { gain: number; outputGain: number; muteGain: number }>()
  let automatedVolumeTargets = new Set<string>()
  const dirtyStaticGainTargets = new Set<string>()

  const stateFor = (trackId: string) => {
    const held = chainStates.get(trackId)

    if (held) return held
    const created = createChainInstanceState()
    chainStates.set(trackId, created)

    return created
  }

  // Every track's chain, with or without nodes: playback is delayed by the latest plug-in path anywhere in the project,
  // so the monitor has to be delayed with it.
  const resolveProjectGraph = () => {
    const requested = Array.from(chainAdmissions, ([trackId, admission]): [string, MixerTrackFx] => (
      [trackId, { instances: [...admission.intent() ?? []] }]
    ))

    return resolveLiveMixerGraph(currentTracks, { ...Object.fromEntries(requested), ...Object.fromEntries(trackFx) }, options.getMasterFx())
  }

  const ringOut = createRingOut()

  // The path of the last monitor stays until its sound has come out of it, and a monitor that starts meanwhile takes it
  // over. The tails of all held tracks add up to at least that of any route through them.
  const syncRingOut = () => {
    const ctx = options.getAudioContext()

    if (monitors.size > 0) ringOut.cancel()
    else if (ctx && inputs.size > 0 && !ringOut.active()) {
      const { tail } = getEffectChainTiming(Array.from(inputs.keys(), (id) => trackFxInstances.get(id) ?? []).flat(), ctx.sampleRate, currentBpm)
      const latencyFrames = resolveMixerTiming(resolveProjectGraph(), ctx.sampleRate, currentBpm).graphLatencyFrames

      ringOut.start(ctx, { latencyFrames, tail }, () => {
        options.onSoundingChange?.()
        refreshMixerRouting()
      })
    }

    options.onSoundingChange?.()
  }

  const publishGraphLatency = () => {
    const ctx = options.getAudioContext()

    if (!ctx) {
      options.onGraphLatencyChange?.(null)

      return
    }

    const graph = resolveProjectGraph()
    options.onGraphLatencyChange?.(resolveMixerTiming(graph, ctx.sampleRate, currentBpm).graphLatencyFrames)
  }

  const applyAuxiliaryRoutes = () => {
    const ctx = options.getAudioContext()

    if (!ctx) return
    const activeSidechains = new Set<string>()

    for (const route of sidechainRoutes) {
      const source = outputs.get(route.sourceTrackId)

      const targetInstance = findExternalSidechainTarget(
        trackFxInstances.get(route.targetTrackId),
        route.effectInstanceId,
      )

      if (!source || !targetInstance) continue
      const compressor = chainStates.get(route.targetTrackId)?.resources.compressors.get(route.effectInstanceId)?.chain()
      const owned = chainStates.get(route.targetTrackId)?.resources.staticWorklets.get(route.effectInstanceId)
      const targetNode = compressor?.workletNode ?? (owned && isSidechainCapableKind(owned.kind) ? owned.node : undefined)

      if (!targetNode) continue
      const edgeId = `sidechain:${sidechainRouteIdentity(route.targetTrackId, route.effectInstanceId)}`
      activeSidechains.add(edgeId)
      const existing = sidechainEdges.get(edgeId)

      if (existing?.source === source && existing.target === targetNode) continue

      if (existing) disconnectEdgeNodes(existing)
      const delay = ctx.createDelay()
      source.connect(delay)
      delay.connect(targetNode, 0, 1)
      sidechainEdges.set(edgeId, { source, target: targetNode, delay })
    }

    for (const [edgeId, edge] of sidechainEdges) {
      if (activeSidechains.has(edgeId)) continue
      disconnectEdgeNodes(edge)
      sidechainEdges.delete(edgeId)
    }

    if (cueTrackIds.size > 0 && cueDestination && !cueBus) {
      cueBus = createCueBus(ctx, cueDestination)
    }

    const activeCues = new Set<string>()

    if (cueBus) {
      for (const trackId of cueTrackIds) {
        const source = outputs.get(trackId)

        if (!source) continue
        const edgeId = `cue:${trackId}`
        activeCues.add(edgeId)

        if (cueEdges.has(edgeId)) continue
        const delay = ctx.createDelay()
        source.connect(delay)
        delay.connect(cueBus)
        cueEdges.set(edgeId, { source, target: cueBus, delay })
      }
    }

    for (const [edgeId, edge] of cueEdges) {
      if (activeCues.has(edgeId)) continue
      disconnectEdgeNodes(edge)
      cueEdges.delete(edgeId)
    }

    if ((!cueDestination || cueTrackIds.size === 0) && cueBus) {
      cueBus.disconnect()
      cueBus = null
    }
  }

  const rebuildTrackRouting = (
    trackId: string,
    nodes: TrackNodeGroup,
    instances = trackFxInstances.get(trackId) ?? [],
  ) => {
    let wasUnfinished = false

    const reconnect = () => {
      wasUnfinished = unfinishedGraphPublications.has(trackId)
      unfinishedGraphPublications.add(trackId)
      disconnectAudioNodes([nodes.fxInput, nodes.mute, nodes.gain])
      connectFxChain(nodes.fxInput, nodes.postFx, {
        instances: stateFor(trackId).stageConfigs(instances),
      })
      nodes.postFx.connect(nodes.mute)
      nodes.mute.connect(nodes.gain)
      nodes.gain.connect(nodes.pan.splitter)
      nodes.pan.merger.connect(nodes.output)
      stateFor(trackId).drainRetired()
    }

    const ctx = options.getAudioContext()

    if (!ctx) {
      routingTransitionOwners.get(trackId)?.cancel()
      reconnect()

      return
    }

    let transitionOwner = routingTransitionOwners.get(trackId)

    if (!transitionOwner) {
      transitionOwner = createGainTransitionOwner(nodes.postFx, () => ctx.currentTime, options.transitionScheduler)
      routingTransitionOwners.set(trackId, transitionOwner)
    }

    const settle = () => {
      if (!wasUnfinished) unfinishedGraphPublications.delete(trackId)
    }

    if (!waitingForChain.has(trackId)) {
      transitionOwner.request(reconnect, settle)

      return
    }

    transitionOwner.open(reconnect)
    waitingForChain.delete(trackId)
    settle()
  }

  const ensureTrackNodes = (trackId: string): TrackNodeGroup => {
    options.ensureAudio()
    const ctx = assertDefined(options.getAudioContext(), 'Audio runtime was not initialized')

    let input = inputs.get(trackId)
    const createdInput = !input

    if (!input) {
      input = ctx.createGain()
      inputs.set(trackId, input)
      const releases = trackNodeReleases.get(trackId) ?? []
      releases.push(observeResource(options.resourceObserver, 'audio-nodes', input))
      trackNodeReleases.set(trackId, releases)
    }

    let fxInput = fxInputs.get(trackId)

    if (!fxInput) {
      fxInput = ctx.createGain()
      input.connect(fxInput)
      fxInputs.set(trackId, fxInput)
      trackNodeReleases.get(trackId)?.push(observeResource(options.resourceObserver, 'audio-nodes', fxInput))
    }

    let gain = gains.get(trackId)

    if (!gain) {
      gain = ctx.createGain()
      gain.gain.value = 1
      gains.set(trackId, gain)
      trackNodeReleases.get(trackId)?.push(observeResource(options.resourceObserver, 'audio-nodes', gain))
    }

    let mute = muteGains.get(trackId)

    if (!mute) {
      mute = ctx.createGain()
      mute.gain.value = 1
      muteGains.set(trackId, mute)
      trackNodeReleases.get(trackId)?.push(observeResource(options.resourceObserver, 'audio-nodes', mute))
    }

    let output = outputs.get(trackId)

    if (!output) {
      output = ctx.createGain()
      output.gain.value = 1
      outputs.set(trackId, output)
      trackNodeReleases.get(trackId)?.push(observeResource(options.resourceObserver, 'audio-nodes', output))
    }

    let pan = pans.get(trackId)

    if (!pan) {
      const splitter = ctx.createChannelSplitter(2)
      const left = ctx.createGain()
      const right = ctx.createGain()
      const merger = ctx.createChannelMerger(2)
      gain.channelCount = 2
      gain.channelCountMode = 'explicit'
      gain.channelInterpretation = 'speakers'
      splitter.connect(left, 0)
      splitter.connect(right, 1)
      left.connect(merger, 0, 0)
      right.connect(merger, 0, 1)
      pan = { splitter, left, right, merger }
      pans.set(trackId, pan)

      for (const node of [splitter, left, right, merger]) {
        trackNodeReleases.get(trackId)?.push(observeResource(options.resourceObserver, 'audio-nodes', node))
      }
    }

    let postFx = postFxOutputs.get(trackId)

    if (!postFx) {
      postFx = ctx.createGain()
      postFxOutputs.set(trackId, postFx)
      trackNodeReleases.get(trackId)?.push(observeResource(options.resourceObserver, 'audio-nodes', postFx))
    }

    const nodes = { input, fxInput, postFx, mute, gain, pan, output }

    if (createdInput) {
      waitingForChain.add(trackId)
      // The chain asked for before there were nodes installs through the same path as any request, and opens the track
      // when it is wired. runTrackFxInstances has already reported a failure.
      const installing = chainAdmissions.get(trackId)?.replay((instances) => runTrackFxInstances(trackId, instances, ctx), 'dropped')

      if (installing) void installing.catch(() => undefined)
      else rebuildTrackRouting(trackId, nodes)
    }

    return nodes
  }

  const bypassStaticWorklet = (
    trackId: string,
    instanceId: string,
    chain: StaticWorkletNodeChain,
  ) => {
    if (chainStates.get(trackId)?.resources.staticWorklets.get(instanceId) !== chain) return
    bumpRevision(trackId)
    stateFor(trackId).close(instanceId)
    const admission = chainAdmissions.get(trackId)
    const requested = admission?.intent()

    if (requested) admission?.adopt(requested.filter((instance) => instance.id !== instanceId))
    const instances = (trackChainInstances.get(trackId) ?? []).filter((instance) => instance.id !== instanceId)
    trackChainInstances.set(trackId, instances)
    trackFxInstances.set(trackId, instances)
    trackFx.set(trackId, { instances })
    const transaction = options.workletBudget.begin(`track:${trackId}`, 0)
    options.workletBudget.commit(transaction, countStaticWorklets(instances))
    const nodes = inputs.has(trackId) && gains.has(trackId) ? ensureTrackNodes(trackId) : null

    try {
      if (nodes) rebuildTrackRouting(trackId, nodes)
      applyAuxiliaryRoutes()

      if (chain.kind === 'spectral') refreshMixerRouting()
    } catch (error) {
      unfinishedGraphPublications.add(trackId)
      throw error
    }
  }

  // What the graph needs after a chain update: latency, routing and auxiliary routes. One in-place parameter edit
  // (same ids and kinds, no node replaced, no rebuild, same latency) changes none of them, so a live gesture skips it.
  const settleTrackGraph = (
    trackId: string,
    { previous, instances, changed, ownedIds, requiresRoutingRebuild, publicationPending }: ChainCommit,
  ) => {
    const ctx = options.getAudioContext()

    if (!ctx) return { settled: false, inPlace: false }
    const rebuild = requiresRoutingRebuild || publicationPending

    const inPlace = previous !== undefined && ownedIds.size === 0 && !rebuild &&
      !changed.some((instance) => instance.kind === 'spectral') &&
      getEffectChainTiming(previous, ctx.sampleRate, currentBpm).latencyFrames ===
        getEffectChainTiming(instances, ctx.sampleRate, currentBpm).latencyFrames

    if (!inPlace) publishGraphLatency()
    const nodes = inputs.has(trackId) && gains.has(trackId) ? ensureTrackNodes(trackId) : null

    // Before the routing, which may open the track: the first sound through new nodes already has its automated values.
    if (!inPlace) options.onTrackNodesBuilt?.(trackId)

    if (rebuild && nodes) {
      rebuildTrackRouting(trackId, nodes)
    } else if (!routingTransitionOwners.get(trackId)?.pending()) {
      stateFor(trackId).drainRetired()
    }

    if (inPlace) return { settled: true, inPlace }
    applyAuxiliaryRoutes()

    if (instances.some((instance) => instance.kind === 'spectral')) refreshMixerRouting()

    return { settled: true, inPlace }
  }

  const runTrackFxInstances = async (trackId: string, instances: AudioEffectRuntimeInstance[], ctx: AudioContext) => (
    await createEffectChainTransaction({
      owner: `track:${trackId}`,
      budget: options.workletBudget,
      bpm: () => currentBpm,
      eqChannelCount: () => options.getDestination()?.maxChannelCount ?? ctx.destination.maxChannelCount ?? 2,
      faultGeneration: options.getFaultGeneration,
      reportFault: (generation, kind, code, context) => options.onWorkletFault?.(generation, kind, code, context),
      installed: () => trackChainInstances.get(trackId),
      install: (installed) => {
        trackChainInstances.set(trackId, installed)
        trackFxInstances.set(trackId, installed)
        trackFx.set(trackId, { instances: installed })
      },
      resources: () => stateFor(trackId).resources,
      publishResources: stateFor(trackId).publish,
      retire: stateFor(trackId).retire,
      liveParams: () => stateFor(trackId).liveParams,
      revision: () => trackFxInstanceRevisions.get(trackId),
      bumpRevision: () => bumpRevision(trackId),
      publicationPending: () => unfinishedGraphPublications.has(trackId) || waitingForChain.has(trackId),
      beginPublication: () => { unfinishedGraphPublications.add(trackId) },
      finishPublication: () => { unfinishedGraphPublications.delete(trackId) },
      bypassStaticWorklet: (instanceId, chain) => bypassStaticWorklet(trackId, instanceId, chain),
      passUnprocessed: () => {
        if (waitingForChain.has(trackId)) rebuildTrackRouting(trackId, ensureTrackNodes(trackId), [])
      },
      route: (commit) => settleTrackGraph(trackId, commit),
    }).apply(ctx, instances)
  ).disposition

  // Every chain request, whole or single, goes through the track's admission: an equal request joins the work still
  // running (failure included) and a different one supersedes it in applyTrackFxInstances. Without nodes the request
  // is only kept, and the revision moves so the work of the chain it replaces cannot commit over it.
  const setTrackFxInstances = (trackId: string, instances: AudioEffectRuntimeInstance[]): Promise<EngineDisposition> => {
    const ctx = inputs.has(trackId) ? options.getAudioContext() : null

    if (!ctx) bumpRevision(trackId)

    const admission = admissionFor(trackId)
    const previous = admission.intent() ?? []
    const requested = normalizeAudioEffectRuntimeInstances(instances)
    const result = admission.admit(requested, ctx ? (chain) => runTrackFxInstances(trackId, chain, ctx) : undefined, 'dropped')
    const sampleRate = options.getAudioContext()?.sampleRate

    // A track without nodes has no install to publish after. Parameter edits keep the latency, so a gesture stays cheap.
    if (!ctx && sampleRate && getEffectChainTiming(previous, sampleRate, currentBpm).latencyFrames !==
      getEffectChainTiming(requested, sampleRate, currentBpm).latencyFrames) publishGraphLatency()

    return result
  }

  // Replaces one instance of the chain last requested, installed or not. Resolves 'not-held' when that chain does not
  // hold the id, so the caller sends the whole chain instead.
  const replaceTrackFxInstance = async (trackId: string, instance: AudioEffectRuntimeInstance): Promise<EngineDisposition | 'not-held'> => {
    const requested = chainAdmissions.get(trackId)?.intent()

    if (!requested?.some((entry) => entry.id === instance.id)) return 'not-held'

    return setTrackFxInstances(trackId, requested.map((entry) => entry.id === instance.id ? instance : entry))
  }

  const releaseTrackNodes = (trackId: string) => {
    routingTransitionOwners.get(trackId)?.dispose()
    routingTransitionOwners.delete(trackId)
    const gain = gains.get(trackId)
    const mute = muteGains.get(trackId)
    const pan = pans.get(trackId)
    const input = inputs.get(trackId)
    const postFx = postFxOutputs.get(trackId)
    const output = outputs.get(trackId)
    const panNodes = pan ? [pan.splitter, pan.left, pan.right, pan.merger] : []
    const fxInput = fxInputs.get(trackId)
    const removedNodes = new Set<AudioNode>([gain, mute, input, fxInput, postFx, output, ...panNodes].flatMap((node) => node ? [node] : []))
    removeLiveMixerEdgesForNodes(edgeRuntimes, removedNodes)
    removeLiveMixerEdgesForNodes(sidechainEdges, removedNodes)
    removeLiveMixerEdgesForNodes(cueEdges, removedNodes)
    disconnectAudioNodes([gain, mute, ...(pan ? [pan.splitter, pan.left, pan.right, pan.merger] : [])])
    gains.delete(trackId)
    muteGains.delete(trackId)
    pans.delete(trackId)
    appliedStaticGains.delete(trackId)
    dirtyStaticGainTargets.delete(trackId)
    disconnectAudioNodes([input, fxInput])
    inputs.delete(trackId)
    fxInputs.delete(trackId)
    disconnectAudioNodes([postFx])
    postFxOutputs.delete(trackId)
    disconnectAudioNodes([output])
    outputs.delete(trackId)

    trackFxInstances.delete(trackId)
    trackChainInstances.delete(trackId)
    unfinishedGraphPublications.delete(trackId)
    waitingForChain.delete(trackId)
    // The chain last asked for waits for the next nodes; work still installing it must not commit onto these.
    chainAdmissions.get(trackId)?.park()
    bumpRevision(trackId)
    trackFx.delete(trackId)
    options.workletBudget.releaseOwner(`track:${trackId}`)
    const chainState = chainStates.get(trackId)

    chainState?.closeAll()
    chainState?.drainRetired()

    chainStates.delete(trackId)

    for (const release of trackNodeReleases.get(trackId) ?? []) release()
    trackNodeReleases.delete(trackId)
  }

  const disposeTrack = (trackId: string) => {
    releaseTrackNodes(trackId)

    for (const monitor of monitors) if (monitor.trackId === trackId) monitors.delete(monitor)
    syncRingOut()
    chainAdmissions.delete(trackId)
    trackFxInstanceRevisions.delete(trackId)
    options.disposeSynthTrack(trackId)
  }

  const clear = () => {
    const trackIds = new Set([...mixedTrackIds, ...inputs.keys()])

    // All nodes first: with none left there is nothing to ring out.
    for (const trackId of trackIds) releaseTrackNodes(trackId)
    monitors.clear()
    ringOut.cancel()

    for (const trackId of trackIds) disposeTrack(trackId)
    mixedTrackIds.clear()
    clearLiveMixerEdges(edgeRuntimes)

    for (const edge of sidechainEdges.values()) disconnectEdgeNodes(edge)

    for (const edge of cueEdges.values()) disconnectEdgeNodes(edge)
    sidechainEdges.clear()
    cueEdges.clear()
    cueBus?.disconnect()
    cueBus = null
    cueDestination = null
    sidechainRoutes = []
    cueTrackIds.clear()
    outputs.clear()
    gains.clear()
    muteGains.clear()
    postFxOutputs.clear()
    inputs.clear()
    fxInputs.clear()

    for (const trackId of trackFxInstances.keys()) options.workletBudget.releaseOwner(`track:${trackId}`)
    trackFxInstances.clear()
    chainAdmissions.clear()
    trackChainInstances.clear()
    trackFxInstanceRevisions.clear()
    trackFx.clear()

    for (const state of chainStates.values()) {
      state.closeAll()
      state.drainRetired()
    }

    chainStates.clear()
    options.onGraphLatencyChange?.(null)
    currentTracks = []
    appliedStaticGains.clear()
    automatedVolumeTargets.clear()
    dirtyStaticGainTargets.clear()
  }

  const refreshMixerRouting = () => {
    const ctx = options.getAudioContext()
    const masterInput = options.getMasterInput()

    if (!ctx || !masterInput) return
    const graph = resolveProjectGraph()
    const trackIds = new Set<string>(graph.channels.map((entry) => entry.channel.id))

    for (const id of mixedTrackIds) if (!trackIds.has(id)) disposeTrack(id)
    mixedTrackIds = trackIds
    publishGraphLatency()
    const channelsById = new Map(graph.channels.map((entry) => [entry.channel.id, entry]))
    // Nodes built during a monitoring session stay until it has rung out: releasing a return when its send goes quiet would cut
    // the send fade and the reverb tail. A Set visits what is added while it is iterated, so this follows every route.
    const held = monitors.size > 0 || ringOut.active() ? [...Array.from(monitors, (monitor) => monitor.trackId), ...inputs.keys()] : []
    const routed = new Set<string>(held.filter((id) => trackIds.has(id)))

    for (const id of routed) {
      const channel = channelsById.get(id)

      if (channel?.outputTargetId) routed.add(channel.outputTargetId)

      for (const send of channel?.sends ?? []) routed.add(send.targetId)
    }

    for (const id of Array.from(inputs.keys())) if (!routed.has(id)) releaseTrackNodes(id)
    const channels = graph.channels.filter((entry) => routed.has(entry.channel.id))
    const trackNodes = new Map<string, TrackNodeGroup>()
    const staticGainSync = new Map<string, { gain: boolean; outputGain: boolean; muteGain: boolean; created: boolean }>()

    for (const resolvedTrack of channels) {
      const trackId = resolvedTrack.channel.id
      const prior = appliedStaticGains.get(trackId)
      const created = !prior || !gains.has(trackId) || !outputs.has(trackId)
      const trackVolume = Number.isFinite(resolvedTrack.channel.volume) ? resolvedTrack.channel.volume : 0
      const gain = created || dirtyStaticGainTargets.has(trackId) || prior?.gain !== trackVolume
      const outputGain = created || prior?.outputGain !== resolvedTrack.outputGain
      const muteGain = created || prior?.muteGain !== (resolvedTrack.channel.muted ? 0 : 1)

      if (gain || outputGain || muteGain) staticGainSync.set(trackId, { gain, outputGain, muteGain, created })
      trackNodes.set(trackId, ensureTrackNodes(trackId))
    }

    applyLiveMixerGraph({
      graph: { ...graph, channels },
      timingGraph: graph,
      masterInput,
      trackNodes,
      edgeRuntimes,
      staticGainSync,
      automatedVolumeTargets,
      createGain: () => ctx.createGain(),
      createDelay: () => ctx.createDelay(),
      createRetirementSource: () => createSilentSource(ctx),
      observeEdgeResource: (node) => observeResource(options.resourceObserver, 'audio-nodes', node),
      currentTime: ctx.currentTime,
      sampleRate: ctx.sampleRate,
      bpm: currentBpm,
    })

    for (const resolvedTrack of channels) {
      appliedStaticGains.set(resolvedTrack.channel.id, {
        gain: Number.isFinite(resolvedTrack.channel.volume) ? resolvedTrack.channel.volume : 0,
        outputGain: resolvedTrack.outputGain,
        muteGain: resolvedTrack.channel.muted ? 0 : 1,
      })
      dirtyStaticGainTargets.delete(resolvedTrack.channel.id)
    }

    // After the static gains, which would overwrite what it restores.
    for (const [trackId, sync] of staticGainSync) if (sync.created) options.onTrackNodesBuilt?.(trackId)
    applyAuxiliaryRoutes()
  }

  return {
    publishGraphLatency,
    isSounding: () => monitors.size > 0 || ringOut.active(),
    connectRecordingMonitor: (trackId: string, source: AudioNode) => {
      const monitor = { trackId }
      monitors.add(monitor)

      const release = () => {
        if (!monitors.delete(monitor)) return
        syncRingOut()
        refreshMixerRouting()
      }

      let input: GainNode

      try {
        syncRingOut()
        refreshMixerRouting()
        input = ensureTrackNodes(trackId).input
        source.connect(input)
      } catch (error) {
        release()
        throw error
      }

      return () => {
        safeDisconnect(source, input)
        release()
      }
    },
    getTrackOutput: (trackId: string) => outputs.get(trackId),
    updateTrackGains: (tracks: RuntimeTrack[]) => {
      currentTracks = tracks
      refreshMixerRouting()
    },
    previewTrackVolume: (trackId: string, volume: number, muted: boolean) => {
      const gain = gains.get(trackId)
      const mute = muteGains.get(trackId)
      const ctx = options.getAudioContext()

      if (!gain || !mute || !ctx) return
      const targetVolume = Number.isFinite(volume) ? Math.max(0, volume) : 0

      try {
        rampAudioParam(gain.gain, targetVolume, ctx.currentTime)
        rampAudioParam(mute.gain, muted ? 0 : 1, ctx.currentTime)
      } catch {}
    },
    setTrackFxInstances,
    replaceTrackFxInstance,
    setExternalSidechainRoutes: (routes: ExternalSidechainRoute[]) => {
      const seen = new Set<string>()

      for (const route of routes) {
        if (route.sourceTrackId === route.targetTrackId) throw new Error('An effect cannot sidechain from its own track.')
        const identity = sidechainRouteIdentity(route.targetTrackId, route.effectInstanceId)

        if (seen.has(identity)) throw new Error('An effect can have only one external sidechain route.')
        seen.add(identity)
      }

      sidechainRoutes = routes
      applyAuxiliaryRoutes()
      publishGraphLatency()
    },
    setCueTrackIds: (trackIds: readonly string[]) => {
      cueTrackIds = new Set(trackIds)
      applyAuxiliaryRoutes()
      publishGraphLatency()
    },
    setCueDestination: (destination: AudioNode | null) => {
      const ctx = options.getAudioContext()

      if (destination && ctx && destination === ctx.destination) {
        throw new Error('Cue destination must be distinct from the main audio destination.')
      }

      if (cueDestination === destination) return

      for (const edge of cueEdges.values()) disconnectEdgeNodes(edge)
      cueEdges.clear()
      cueBus?.disconnect()
      cueBus = null
      cueDestination = destination
      applyAuxiliaryRoutes()
      publishGraphLatency()
    },
    resolveTrackAutomationBindings: (trackId: string, parameterId: string, effectInstanceId?: string): AutomationAudioBinding[] => {
      if (!inputs.has(trackId)) return []
      const trackNodes = ensureTrackNodes(trackId)

      if (parameterId === 'volume') return [{ param: trackNodes.gain.gain, valueToAudioValue: (value) => value }]

      return chainStates.get(trackId)?.automationBindings(parameterId, effectInstanceId) ?? []
    },
    setAutomatedVolumeTargets: (envelopes: readonly AutomationEnvelope[]) => {
      const nextTargets = new Set(envelopes.flatMap((envelope) => {
        if (!envelope.enabled || envelope.parameterId !== 'volume') return []

        if (envelope.target.kind === 'master') return ['master']

        if (envelope.target.kind === 'track') return [envelope.target.trackId]

        return []
      }))

      for (const target of automatedVolumeTargets) {
        if (nextTargets.has(target)) continue

        if (target === 'master') {
          const parameter = options.getMasterInput()?.gain

          if (parameter) forgetAudioParamValue(parameter)
        } else {
          const parameter = gains.get(target)?.gain
          dirtyStaticGainTargets.add(target)

          if (parameter) forgetAudioParamValue(parameter)
        }
      }

      for (const target of nextTargets) {
        if (automatedVolumeTargets.has(target)) continue

        const parameter = target === 'master'
          ? options.getMasterInput()?.gain
          : gains.get(target)?.gain

        if (parameter) forgetAudioParamValue(parameter)
      }

      automatedVolumeTargets = nextTargets
      refreshMixerRouting()
    },
    setBpm: (bpm: number) => {
      currentBpm = bpm
      let failure: unknown

      for (const [trackId, chainState] of chainStates) {
        for (const [instanceId, state] of chainState.resources.delays) {
          try {
            state.setBpm(bpm)
          } catch (error) {
            bumpRevision(trackId)
            chainState.liveParams.delete(instanceId)
            failure ??= error
          }
        }
      }

      try {
        publishGraphLatency()
      } catch (error) {
        failure ??= error
      }

      if (failure !== undefined) throw failure
    },
    disposeTrack,
    clear,
  }
}
