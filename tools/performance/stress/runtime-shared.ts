// The pieces of the app the browser generator needs, in one place so the generator imports a single surface.
import { automationRatioToValue, automationTargetKey, getAutomationParameterDescriptor, type AutomationEnvelope, type AutomationTarget } from "@daw-browser/shared"
import type { PlannedLane } from "./plan"

export {
  INSTRUMENT_CONTRACTS, createDefaultAutoFilterParams, createDefaultCompressorParams, createDefaultDelayParams, createDefaultEqParams, createDefaultGateParams,
  createDefaultLimiterParams, createDefaultReverbParams, createDefaultSaturatorParams, createDefaultUtilityParams, type AudioEffectKind,
} from "@daw-browser/shared"

// Mixer lanes carry the staged level: "volume-factor" multiplies it, "pan" lanes carry their -1..1 value as planned. Device lanes map the 0..1 ratio through the parameter's own range.
export const automationEnvelopeFor = (projectId: string, trackId: string, effectInstanceId: string | undefined, lane: PlannedLane, stagedVolume: number): AutomationEnvelope => {
  const target: AutomationTarget = effectInstanceId === undefined ? { kind: "track", trackId } : { kind: "track", trackId, effectInstanceId }
  const descriptor = getAutomationParameterDescriptor(lane.parameterId)

  if (!descriptor) throw new Error(`Unknown automation parameter ${lane.parameterId}.`)

  return {
    id: crypto.randomUUID(),
    projectId,
    target,
    targetKey: automationTargetKey(target, lane.parameterId),
    parameterId: lane.parameterId,
    enabled: true,
    updatedAt: Date.now(),
    points: lane.points.map((point, index) => ({
      id: `p${index}`,
      timeSec: point.timeSec,
      value: lane.mode === "ratio" ? automationRatioToValue(descriptor, point.value) : Math.max(descriptor.min, Math.min(descriptor.max, point.value * stagedVolume)),
      interpolation: point.interpolation,
    })),
  }
}
