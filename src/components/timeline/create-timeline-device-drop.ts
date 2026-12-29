import { onCleanup, type Accessor } from "solid-js";
import type { ArpeggiatorParams, TrackInstrumentParams } from "@daw-browser/shared";
import type { Track, TrackKind } from "@daw-browser/timeline-core/types";
import { tracked } from "~/hooks/useTimelineHistory";
import { buildClipCreateHistoryEntry } from "~/lib/clip-create";
import type { BrowserDragPayload, BrowserDropTarget } from "~/lib/timeline-browser/browser-drag-types";
import { audioEffectDeviceRef, type CreatedMidiClip, type InsertedAudioEffects, type SavedDevice, type TimelineDeviceInsertActions } from "~/lib/timeline-device-insert-actions";
import { applyCreatedTrackInsertion, tracksWithCreated, type RemoveCreatedTrack } from "~/lib/timeline-track-creation-rollback";
import { buildEffectParamsHistoryEntry } from "~/lib/undo/builders";
import { buildDeviceInsertHistoryEntry } from "~/lib/undo/device-insert-entry";
import { buildCreatedTrackHistoryEntry } from "~/lib/undo/track-duplicate-entry";
import type { BeginStep, HistoryEntry, HistoryStep, TrackEdit } from "~/lib/undo/types";

type TimelineDeviceDropOptions = {
  projectId: Accessor<string>;
  mountedProjectGeneration: Accessor<number>;
  tracks: Accessor<Track[]>;
  deviceInsertActions: Accessor<TimelineDeviceInsertActions | undefined>;
  createTimelineTrack: (options?: { kind?: TrackKind }, behavior?: { pushHistory?: boolean }) => Promise<Track | null>;
  removeCreatedTrack: RemoveCreatedTrack;
  openEffectsForTarget: (targetId: Track["id"] | "master", options?: { preserveClipSelection?: boolean }) => void;
  beginStep: BeginStep;
  trackEdit: TrackEdit;
  notify: (title: string, message: string) => void;
};

// What a drop has saved so far: all its undo step is made of.
type DropWrites = {
  instrument?: SavedDevice<TrackInstrumentParams>;
  arp?: SavedDevice<ArpeggiatorParams>;
  effects?: InsertedAudioEffects;
  clip?: CreatedMidiClip;
};

// One drop, bound to the project it was made in. Another project can open during any save; a copy of this one even has the same track ids.
type Drop = {
  projectId: string;
  isOpen: () => boolean;
  isMounted: () => boolean;
  actions: TimelineDeviceInsertActions;
  payload: BrowserDragPayload;
  step: HistoryStep;
  writes: DropWrites;
};

const chainOf = (payload: BrowserDragPayload) => {
  if (payload.kind === "audio-effect-chain") return payload.chain;

  if (payload.kind !== "instrument-preset" || !payload.preset.audioEffects?.length) return undefined;

  return { id: `instrument-preset:${payload.preset.id}:audio-effects`, name: payload.preset.name, effects: payload.preset.audioEffects };
};

// Resolves whether the instrument and the arpeggiator of the payload are all saved. A preset saves both even if one fails.
const placeInstrumentDevices = async ({ actions, payload, writes }: Drop, trackId: Track["id"]) => {
  if (payload.kind === "midi-effect") {
    if (!actions.canAddArpeggiatorToTarget(trackId)) return false;
    writes.arp = await actions.saveArpeggiatorForTarget(trackId);

    return writes.arp !== undefined;
  }

  if (payload.kind !== "midi-instrument" && payload.kind !== "instrument-preset") return true;

  if (!actions.canSetInstrumentForTarget(trackId)) return false;
  const arp = payload.kind === "instrument-preset" ? payload.preset.midiEffects?.at(-1)?.params : undefined;

  [writes.instrument, writes.arp] = await Promise.all([
    payload.kind === "midi-instrument"
      ? actions.saveDefaultInstrumentForTarget(trackId, payload.instrument)
      : actions.saveInstrumentForTarget(trackId, payload.preset.instrument),
    arp && actions.saveArpeggiatorForTarget(trackId, arp),
  ]);

  return writes.instrument !== undefined && (!arp || writes.arp !== undefined);
};

const insertEffects = async ({ actions, payload, writes }: Drop, targetId: Track["id"] | "master", index?: number) => {
  const record = (inserted: InsertedAudioEffects) => { writes.effects = inserted; };

  if (payload.kind === "audio-effect") return await actions.addAudioEffectToTarget(targetId, payload.effect, index, record);
  const chain = chainOf(payload);

  return !chain || await actions.addAudioEffectChainToTarget(targetId, chain, index, record);
};

// Resolves whether the whole payload is on the target. The clip is last: with it saved, the drop is complete whichever project is open.
const place = async (drop: Drop, targetId: Track["id"] | "master", index?: number) => {
  const chain = chainOf(drop.payload);

  if (chain && !drop.actions.canAddAudioEffectChainToTarget(targetId, chain)) return false;

  if (targetId !== "master" && !await placeInstrumentDevices(drop, targetId)) return false;

  if (!drop.isOpen() || !await insertEffects(drop, targetId, index)) return false;

  if (drop.payload.kind !== "midi-instrument" || targetId === "master") return true;

  return drop.isOpen() && await drop.actions.addMidiClipToTarget(targetId, undefined, (created) => { drop.writes.clip = created; });
};

const buildClipStep = (clip: CreatedMidiClip | undefined) => clip ? [buildClipCreateHistoryEntry(clip)] : [];

const buildDropSteps = (input: { projectId: string; tracks: Track[]; targetId: Track["id"] | "master" }, { instrument, arp, effects, clip }: DropWrites): HistoryEntry[] => {
  const steps: HistoryEntry[] = [];

  if (instrument && !instrument.from) steps.push(buildDeviceInsertHistoryEntry({ ...input, devices: [{ kind: "instrument" }] }));
  else if (instrument?.from && instrument.from !== instrument.to) {
    steps.push(buildEffectParamsHistoryEntry({ ...input, payload: { targetId: input.targetId, effect: "instrument", from: instrument.from, to: instrument.to } }));
  }

  if (arp && !arp.from) steps.push(buildDeviceInsertHistoryEntry({ ...input, devices: [{ kind: "arpeggiator" }] }));
  else if (arp?.from && arp.from !== arp.to) {
    steps.push(buildEffectParamsHistoryEntry({ ...input, payload: { targetId: input.targetId, effect: "arp", from: arp.from, to: arp.to } }));
  }

  if (effects) steps.push(buildDeviceInsertHistoryEntry({ ...input, devices: effects.effects.map(audioEffectDeviceRef) }));

  return [...steps, ...buildClipStep(clip)];
};

// The step of a new track is one snapshot of it: a cloud project gives a restored track a new id, which steps of its devices could not follow.
const buildNewTrackStep = (projectId: string, tracks: Track[], track: Track, { instrument, arp, effects, clip }: DropWrites): HistoryEntry[] => [
  buildCreatedTrackHistoryEntry({
    projectId, track, tracks,
    effects: { instrument: instrument?.to, arp: arp?.to, audioEffects: effects?.effects },
    clips: buildClipStep(clip),
  }),
];

// A cloud write can still be on its way. Its step waits for the server, so an Undo cannot run before the device is there.
// Once the timeline is gone another mount owns the stored history, as with every other edit that waits.
const commitStep = ({ step, writes, isMounted }: Drop, build: (writes: DropWrites) => HistoryEntry[]) => {
  const { instrument, arp, effects, clip } = writes;

  if (!instrument?.queued && !arp?.queued && !effects?.queued) {
    step.commit(build(writes));

    return;
  }

  void Promise.all([instrument?.queued ?? true, arp?.queued ?? true, effects?.queued ?? effects?.effects ?? []]).then(([hasInstrument, hasArp, applied]) => {
    if (!isMounted()) return;
    step.commit(build({
      instrument: hasInstrument ? instrument : undefined,
      arp: hasArp ? arp : undefined,
      effects: applied.length > 0 ? { effects: applied } : undefined,
      clip,
    }));
  });
};

export function createTimelineDeviceDrop(input: TimelineDeviceDropOptions) {
  let mounted = true;
  onCleanup(() => { mounted = false; });

  // Resolves the target when the whole payload is on it.
  const dropOnTarget = async (drop: Drop, targetId: Track["id"] | "master", index?: number) => {
    const target = { projectId: drop.projectId, tracks: input.tracks(), targetId };
    const placed = await place(drop, targetId, index);
    commitStep(drop, (writes) => buildDropSteps(target, writes));

    return placed ? targetId : undefined;
  };

  const dropOnNewTrack = async (drop: Drop) => {
    const before = input.tracks();
    const kind = drop.payload.kind === "audio-effect" || drop.payload.kind === "audio-effect-chain" ? undefined : "instrument";
    const track = await input.createTimelineTrack({ kind }, { pushHistory: false });

    if (!track) {
      drop.step.cancel();

      return undefined;
    }

    const outcome = await applyCreatedTrackInsertion({
      projectId: drop.projectId,
      track,
      apply: async () => drop.isOpen() && await place(drop, track.id),
      devices: () => ({ instrument: drop.writes.instrument?.to, arpeggiator: drop.writes.arp?.to }),
      removeCreatedTrack: input.removeCreatedTrack,
    });

    if (outcome === "removed") drop.step.cancel();
    else commitStep(drop, (writes) => buildNewTrackStep(drop.projectId, tracksWithCreated(before, track), track, writes));

    return outcome === "applied" ? track.id : undefined;
  };

  const run = (drop: Drop, target: Exclude<BrowserDropTarget, { kind: "none" }>) => {
    if (target.kind === "new-track") return dropOnNewTrack(drop);

    return target.kind === "track" ? dropOnTarget(drop, target.trackId) : dropOnTarget(drop, target.targetId, target.index);
  };

  return tracked(input.trackEdit, async (payload: BrowserDragPayload, target: BrowserDropTarget) => {
    const actions = input.deviceInsertActions();

    if (!actions || target.kind === "none") return;

    if (target.kind === "effect-chain" && payload.kind !== "audio-effect" && payload.kind !== "audio-effect-chain") return;
    const projectId = input.projectId();
    const generation = input.mountedProjectGeneration();
    const isOpen = () => input.projectId() === projectId && input.mountedProjectGeneration() === generation;
    const drop: Drop = { projectId, isOpen, isMounted: () => mounted, actions, payload, step: input.beginStep(projectId), writes: {} };

    try {
      const targetId = await run(drop, target);

      if (targetId && isOpen()) input.openEffectsForTarget(targetId, { preserveClipSelection: payload.kind === "midi-instrument" });
    } catch (error) {
      drop.step.cancel();
      input.notify("Device not added", error instanceof Error ? error.message : "The device could not be saved.");
    }
  });
}
