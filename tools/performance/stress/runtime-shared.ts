// The pieces of the app the browser generator needs, in one place so the generator imports a single surface.
import {
  AUDIO_EFFECT_CONTRACTS, INSTRUMENT_CONTRACTS, assignSampleToDrumRackPad, automationRatioToValue, automationTargetKey, createDefaultArpeggiatorParams,
  getAutomationParameterDescriptor, type AudioEffectKind, type AutomationEnvelope, type AutomationTarget, type DrumRackParams, type SamplerZone,
} from "@daw-browser/shared"
import type { PlannedAsset, PlannedLane } from "./plan"

export { AUDIO_EFFECT_CONTRACTS, INSTRUMENT_CONTRACTS, createDefaultArpeggiatorParams, type AudioEffectKind }

// The reference a sampled instrument stores for a local asset (src/hooks/useProjectSamples.ts:550); the loader reads the id after the prefix (src/lib/sample-buffer-loader.ts:41).
export const sampleReference = (asset: PlannedAsset, assetId: string) => ({
  assetKey: assetId,
  url: `local-asset:${assetId}`,
  name: asset.name,
  sourceKind: "recording" as const,
  source: { durationSec: asset.durationSec, sampleRate: asset.sampleRate, channelCount: asset.channelCount },
})

const midiNoteOf = (hz: number) => Math.round(69 + 12 * Math.log2(hz / 440))

// One zone over the whole keyboard. Drum hits play from their start; tones are tuned so the key that matches their pitch plays them unshifted.
export const zoneFor = (asset: PlannedAsset, assetId: string): SamplerZone => ({
  id: `zone-${assetId}`,
  sample: sampleReference(asset, assetId),
  keyLow: 0, keyHigh: 127, velocityLow: 1, velocityHigh: 127,
  rootNote: asset.recipe.kind === "drums" ? 60 : midiNoteOf(asset.recipe.hz),
  tuneCents: 0, gain: 1, pan: 0, roundRobinGroup: 0, roundRobinIndex: 0,
  playbackMode: "one-shot", startSec: 0, endSec: asset.durationSec, crossfadeSec: 0, chokeGroup: 0, envelopeMode: "trigger",
})

// A Drum Rack plays pad i on note i; every distinct pitch a track plays gets a pad, cycling through the track's samples.
export const drumRackFor = (pitches: readonly number[], samples: readonly { asset: PlannedAsset; assetId: string }[]): DrumRackParams => {
  const sample = (index: number) => {
    const entry = samples[index % samples.length]

    if (!entry) throw new Error("A Drum Rack track has no samples.")

    return sampleReference(entry.asset, entry.assetId)
  }

  return [...new Set(pitches)].toSorted((a, b) => a - b).reduce((params, pitch, index) => assignSampleToDrumRackPad(params, `pad-${pitch}`, sample(index)), INSTRUMENT_CONTRACTS["drum-rack"].createDefaultParams())
}

// Mixer lanes carry the staged level: "volume-factor" multiplies it. "pan" lanes carry their -1..1 value as planned. Device lanes map the 0..1 ratio through the parameter's own range.
export const automationEnvelopeFor = (projectId: string, trackId: string, effectInstanceId: string | undefined, lane: PlannedLane, stagedVolume: number): AutomationEnvelope => {
  const target: AutomationTarget = effectInstanceId === undefined ? { kind: "track", trackId } : { kind: "track", trackId, effectInstanceId }
  const descriptor = getAutomationParameterDescriptor(lane.parameterId)

  if (!descriptor) throw new Error(`Unknown automation parameter ${lane.parameterId}.`)

  const valueOf = (value: number) => {
    const mapped = lane.mode === "ratio" ? automationRatioToValue(descriptor, value) : Math.max(descriptor.min, Math.min(descriptor.max, lane.mode === "volume-factor" ? value * stagedVolume : value))

    return descriptor.valueKind === "integer" ? Math.round(mapped) : mapped
  }

  return {
    id: crypto.randomUUID(),
    projectId,
    target,
    targetKey: automationTargetKey(target, lane.parameterId),
    parameterId: lane.parameterId,
    enabled: true,
    updatedAt: Date.now(),
    points: lane.points.map((point, index) => ({ id: `p${index}`, timeSec: point.timeSec, value: valueOf(point.value), interpolation: point.interpolation })),
  }
}
