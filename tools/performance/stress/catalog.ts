// The devices a stress project can use, read from the app's own registries so a new effect or instrument is included without an edit here.
import { AUDIO_EFFECT_KINDS, INSTRUMENT_KINDS, arpeggiatorParamsSchema, getAutomationParameterOptionsForTarget, type AudioEffectKind, type InstrumentKind } from "@daw-browser/shared"

export const effectKinds: readonly AudioEffectKind[] = AUDIO_EFFECT_KINDS

export const instrumentKinds: readonly InstrumentKind[] = INSTRUMENT_KINDS

// Arpeggiator is the only MIDI effect the project format has (control action `arpeggiator.set`); every pattern and rate it accepts is listed here.
export const arpeggiatorPatterns: readonly string[] = arpeggiatorParamsSchema.shape.pattern.options

export const arpeggiatorRates: readonly string[] = arpeggiatorParamsSchema.shape.rate.options

// The first automatable parameter of an effect kind, or undefined for a kind with none (the Spectrum analyser).
export const firstAutomationParameter = (kind: AudioEffectKind): string | undefined => (
  getAutomationParameterOptionsForTarget([{ id: "probe", kind }], "probe").find((option) => option.effectInstanceId === "probe")?.parameterId
)

// Eight different devices in a fixed order, so "devices per track" grows in kind as well as in number and no single device dominates the cost.
export const uniformDeviceCycle: readonly AudioEffectKind[] = ["eq", "compressor", "saturator", "delay", "chorus", "reverb", "limiter", "autofilter"]

export const groupChain: readonly AudioEffectKind[] = ["utility", "eq"]

export const returnChains: readonly (readonly AudioEffectKind[])[] = [["reverb"], ["delay", "chorus"], ["ensemble", "reverb"]]

// The limiter is last, as on a real master. Gain staging keeps it from working; if a meter shows it limiting, the mix is too hot.
export const masterChain: readonly AudioEffectKind[] = ["utility", "eq", "compressor", "limiter"]
