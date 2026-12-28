import type { ArpeggiatorParams, AudioEffectKind, ClipCreateSnapshot, InstrumentKind, TrackInstrumentParams } from "@daw-browser/shared";
import type { Track } from "@daw-browser/timeline-core/types";
import type { DeviceRef, TrackAudioEffectSnapshot } from "~/lib/undo/types";
import type { AudioEffectChainPreset } from "~/lib/audio-effect-chain-presets";

export type AddMidiClipOptions = {
  durationSec?: number;
  startSec?: number;
};

// A clip that is saved, in the project it was added to: that need not be the open one any more.
export type CreatedMidiClip = { projectId: string; trackId: Track["id"]; trackRef: string; clipId: string; clip: ClipCreateSnapshot };

// One device a larger step put on a track. `from` is `to` itself when it was there already; `queued` resolves whether the server took it.
export type SavedDevice<TParams> = { from?: TParams; to: TParams; queued?: Promise<boolean> }

// Effects that were saved in one insert. With `queued`, the server does not have all of them yet; it resolves the ones it took.
type InsertedAudioEffect = TrackAudioEffectSnapshot & { instanceId: string };

export type InsertedAudioEffects = { effects: InsertedAudioEffect[]; queued?: Promise<InsertedAudioEffect[]> };

export const audioEffectDeviceRef = (effect: InsertedAudioEffect): DeviceRef => (
  { kind: "effect", effectKind: effect.effect, instanceId: effect.instanceId }
);

// A `record` callback takes the place of the step an action makes by itself, for a caller whose step is larger.
// The `save` actions make none.
export type TimelineDeviceInsertActions = {
  addMidiClip: () => Promise<void>;
  addMidiClipToTarget: (targetId: Track["id"], options?: AddMidiClipOptions, record?: (created: CreatedMidiClip) => void) => Promise<boolean>;
  canAddMidiClipToTarget: (targetId: Track["id"]) => boolean;
  addArpeggiator: () => void;
  addArpeggiatorToTarget: (targetId: Track["id"]) => Promise<boolean>;
  canAddArpeggiatorToTarget: (targetId: Track["id"]) => boolean;
  saveArpeggiatorForTarget: (targetId: Track["id"], params?: ArpeggiatorParams) => Promise<SavedDevice<ArpeggiatorParams> | undefined>;
  addAudioEffectToTarget: (targetId: Track["id"] | "master", effect: AudioEffectKind, index?: number, record?: (inserted: InsertedAudioEffects) => void) => Promise<boolean>;
  canAddAudioEffectToTarget: (targetId: Track["id"] | "master", effect: AudioEffectKind) => boolean;
  addAudioEffectChainToTarget: (targetId: Track["id"] | "master", chain: AudioEffectChainPreset, index?: number, record?: (inserted: InsertedAudioEffects) => void) => Promise<boolean>;
  canAddAudioEffectChainToTarget: (targetId: Track["id"] | "master", chain: AudioEffectChainPreset) => boolean;
  addEq: () => void;
  addCompressor: () => void;
  addSaturator: () => void;
  addDelay: () => void;
  addReverb: () => void;
  saveDefaultInstrumentForTarget: (targetId: Track["id"], kind: InstrumentKind) => Promise<SavedDevice<TrackInstrumentParams> | undefined>;
  saveInstrumentForTarget: (targetId: Track["id"], instrument: TrackInstrumentParams) => Promise<SavedDevice<TrackInstrumentParams> | undefined>;
  canSetInstrumentForTarget: (targetId: Track["id"]) => boolean;
  canWrite: boolean;
  canAddMidiClip: boolean;
  canAddArpeggiator: boolean;
  canAddEq: boolean;
  canAddCompressor: boolean;
  canAddSaturator: boolean;
  canAddDelay: boolean;
  canAddReverb: boolean;
};
