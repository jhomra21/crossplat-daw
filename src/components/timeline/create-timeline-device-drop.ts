import type { Accessor } from "solid-js";
import type { ArpeggiatorParams, TrackInstrumentParams } from "@daw-browser/shared";
import type { Track, TrackKind } from "@daw-browser/timeline-core/types";
import { ParameterReleaseFailedError } from "~/components/timeline/parameter-gesture-owner";
import { historySection, tracked, type TrackEdit, type useTimelineHistory } from "~/hooks/useTimelineHistory";
import { createSerialQueue } from "~/lib/serial-queue";
import type { BrowserDragPayload, BrowserDropTarget } from "~/lib/timeline-browser/browser-drag-types";
import type { TimelineDeviceInsertActions } from "~/lib/timeline-device-insert-actions";
import type { InsertedTrackDevices } from "~/lib/timeline-repository/types";
import { applyCreatedTrackInsertion } from "~/lib/timeline-track-creation-rollback";
import { loadTrackEffectSnapshot } from "~/lib/track-state-snapshot";
import { buildEffectParamsHistoryEntry } from "~/lib/undo/builders";
import { buildDeviceInsertHistoryEntry } from "~/lib/undo/device-insert-entry";
import { getTrackHistoryRef } from "~/lib/undo/refs";
import { buildCreatedTrackHistoryEntry } from "~/lib/undo/track-duplicate-entry";
import type { HistoryEntry, TrackEffectSnapshot } from "~/lib/undo/types";

type TimelineDeviceDropOptions = {
  projectId: Accessor<string>;
  mountedProjectGeneration: Accessor<number>;
  tracks: Accessor<Track[]>;
  deviceInsertActions: Accessor<TimelineDeviceInsertActions | undefined>;
  createTimelineTrack: (options?: { kind?: TrackKind }, behavior?: { pushHistory?: boolean }) => Promise<Track | null>;
  removeLocalTrack: (trackId: Track["id"]) => void;
  removeCloudTrack: (track: Track, devices: InsertedTrackDevices) => Promise<void>;
  openEffectsForTarget: (targetId: Track["id"] | "master", options?: { preserveClipSelection?: boolean }) => void;
  groupHistory: ReturnType<typeof useTimelineHistory>["groupHistory"];
  trackEdit: TrackEdit;
  notify: (title: string, message: string) => void;
};

type TrackDevices = { instrument?: TrackInstrumentParams; arp?: ArpeggiatorParams };

// One drop, bound to the project it was made in. Another project can open during any save; a copy of this one even has the same track ids.
type Drop = {
  projectId: string;
  isOpen: () => boolean;
  actions: TimelineDeviceInsertActions;
};

// A drop's own steps on its track; whatever else the user did while it saved stays a step of its own.
const isDropStep = (entry: HistoryEntry, trackRef: string) => (
  (entry.type === "device-insert" || entry.type === "effect-params" || entry.type === "clip-create") && entry.data.trackRef === trackRef
);

export function createTimelineDeviceDrop(input: TimelineDeviceDropOptions) {
  // Puts the payload's instrument and arpeggiator on the track and waits for them to save. Undefined when they did not.
  const placeInstrumentDevices = async (drop: Drop, trackId: Track["id"], payload: BrowserDragPayload, inserted?: InsertedTrackDevices) => {
    const { actions } = drop;
    const read = (): TrackDevices => ({ instrument: actions.readInstrumentForTarget(trackId), arp: actions.readArpeggiatorForTarget(trackId) });
    const before = read();

    const place = () => {
      if (payload.kind === "midi-instrument") return actions.switchInstrumentForTarget(trackId, payload.instrument);

      if (payload.kind !== "instrument-preset") return true;

      return actions.setInstrumentForTarget(trackId, payload.preset.instrument)
        && (payload.preset.midiEffects ?? []).every((effect) => actions.setArpeggiatorForTarget(trackId, effect.params));
    };

    const placed = payload.kind === "midi-effect" ? await actions.addArpeggiatorToTarget(trackId) : place();
    const after = read();

    if (inserted) {
      inserted.instrumentInstanceId = after.instrument?.instanceId;
      inserted.arpeggiator = after.arp !== undefined;
    }

    if (!placed) return undefined;

    try {
      await actions.flushInstrumentWrites();
    } catch (error) {
      // The panel has reported it where it failed. It can also be an earlier edit's failure, so the project says whether this drop saved.
      if (!(error instanceof ParameterReleaseFailedError)) throw error;
      const stored = await loadTrackEffectSnapshot(drop.projectId, trackId);

      if (stored.instrument?.instanceId !== after.instrument?.instanceId || (after.arp && !stored.arp)) return undefined;
    }

    return { before, after };
  };

  const chainOf = (payload: BrowserDragPayload) => {
    if (payload.kind === "audio-effect-chain") return payload.chain;

    if (payload.kind !== "instrument-preset" || !payload.preset.audioEffects?.length) return undefined;

    return { id: `instrument-preset:${payload.preset.id}:audio-effects`, name: payload.preset.name, effects: payload.preset.audioEffects };
  };

  const insertEffects = async (drop: Drop, targetId: Track["id"] | "master", payload: BrowserDragPayload, index?: number) => {
    if (payload.kind === "audio-effect") return drop.actions.addAudioEffectToTarget(targetId, payload.effect, index);
    const chain = chainOf(payload);

    return !chain || drop.actions.addAudioEffectChainToTarget(targetId, chain, index);
  };

  // The panel records a replaced device itself, unless another project had opened by then. A device that was not there has no step yet.
  const missingDeviceSteps = (drop: Drop, tracks: Track[], targetId: Track["id"], devices: { before: TrackDevices; after: TrackDevices }, recorded: readonly HistoryEntry[]) => {
    const { before, after } = devices;
    const { projectId } = drop;
    const isRecorded = (effect: "instrument" | "arp") => recorded.some((entry) => entry.type === "effect-params" && entry.data.effect === effect);
    const steps: HistoryEntry[] = [];

    if (after.instrument && !before.instrument) {
      steps.push(buildDeviceInsertHistoryEntry({ projectId, tracks, targetId, devices: [{ kind: "instrument" }] }));
    } else if (after.instrument && before.instrument && before.instrument.instanceId !== after.instrument.instanceId && !isRecorded("instrument")) {
      steps.push(buildEffectParamsHistoryEntry({ projectId, tracks, payload: { targetId, effect: "instrument", from: before.instrument, to: after.instrument } }));
    }

    if (after.arp && !before.arp) {
      steps.push(buildDeviceInsertHistoryEntry({ projectId, tracks, targetId, devices: [{ kind: "arpeggiator" }] }));
    } else if (after.arp && before.arp && JSON.stringify(before.arp) !== JSON.stringify(after.arp) && !isRecorded("arp")) {
      steps.push(buildEffectParamsHistoryEntry({ projectId, tracks, payload: { targetId, effect: "arp", from: before.arp, to: after.arp } }));
    }

    return steps;
  };

  const dropOnTrack = async (drop: Drop, trackId: Track["id"], payload: BrowserDragPayload) => {
    const { actions } = drop;
    const tracks = input.tracks();
    const trackRef = getTrackHistoryRef(tracks.find((track) => track.id === trackId));
    const chain = chainOf(payload);

    if (payload.kind === "instrument-preset" && chain && !actions.canAddAudioEffectChainToTarget(trackId, chain)) return false;
    let devices: Awaited<ReturnType<typeof placeInstrumentDevices>>;

    return input.groupHistory(drop.projectId, async () => {
      devices = await placeInstrumentDevices(drop, trackId, payload);

      if (!devices || !drop.isOpen() || !await insertEffects(drop, trackId, payload)) return false;

      return payload.kind !== "midi-instrument" || actions.addMidiClipToTarget(trackId);
    }, (entries) => {
      const own = entries.filter((entry) => isDropStep(entry, trackRef));
      const steps = devices ? [...missingDeviceSteps(drop, tracks, trackId, devices, own), ...own] : own;

      return [...historySection(drop.projectId, steps), ...entries.filter((entry) => !own.includes(entry))];
    });
  };

  // The step of a new track is one snapshot of it: a cloud project gives a restored track a new id, which steps of its devices could not follow.
  const dropOnNewTrack = async (drop: Drop, payload: BrowserDragPayload) => {
    const kind = payload.kind === "audio-effect" || payload.kind === "audio-effect-chain" ? undefined : "instrument";
    let created: { track: Track; tracks: Track[]; effects?: TrackEffectSnapshot } | undefined;

    return input.groupHistory(drop.projectId, async () => {
      const track = await input.createTimelineTrack({ kind }, { pushHistory: false });

      if (!track) return undefined;
      const tracks = input.tracks();
      created = { track, tracks };
      const devices: InsertedTrackDevices = {};

      const applied = await applyCreatedTrackInsertion({
        projectId: drop.projectId,
        track,
        devices,
        isCurrentProject: drop.isOpen,
        apply: async () => {
          if (!drop.isOpen()) return false;

          if (!await placeInstrumentDevices(drop, track.id, payload, devices)) return false;

          if (!drop.isOpen() || !await insertEffects(drop, track.id, payload)) return false;
          // A cloud read that fails must not take the finished drop back: undo stays whole, redo then restores the track without devices.
          const effects = await loadTrackEffectSnapshot(drop.projectId, track.id).catch(() => ({}));

          // The clip is last: with it saved, the drop is complete whichever project is open.
          if (payload.kind === "midi-instrument" && (!drop.isOpen() || !await drop.actions.addMidiClipToTarget(track.id))) return false;
          created = { track, tracks, effects };

          return true;
        },
        removeLocalTrack: input.removeLocalTrack,
        removeCloudTrack: input.removeCloudTrack,
      });

      return applied ? track.id : undefined;
    }, (entries) => {
      if (!created) return entries;
      const { track, tracks, effects } = created;
      const trackRef = getTrackHistoryRef(track);

      if (effects) {
        const clips = entries.flatMap((entry) => entry.type === "clip-create" && isDropStep(entry, trackRef) ? [entry] : []);
        const others = entries.filter((entry) => !isDropStep(entry, trackRef));

        return [buildCreatedTrackHistoryEntry({ projectId: drop.projectId, track, tracks, effects, clips }), ...others];
      }

      // Rolled back. An effect or a clip on a track that stayed is the user's; its instrument and arpeggiator were the drop's.
      return entries.filter((entry) => !isDropStep(entry, trackRef)
        || entry.type === "clip-create"
        || entry.type === "device-insert" && entry.data.device.kind === "effect");
    });
  };

  const run = async (drop: Drop, payload: BrowserDragPayload, target: BrowserDropTarget) => {
    if (target.kind === "none" || !drop.isOpen()) return;
    const placed = { preserveClipSelection: payload.kind === "midi-instrument" };

    if (target.kind === "new-track") {
      const trackId = await dropOnNewTrack(drop, payload);

      if (trackId && drop.isOpen()) input.openEffectsForTarget(trackId, placed);

      return;
    }

    if (target.kind === "effect-chain") {
      if (payload.kind !== "audio-effect" && payload.kind !== "audio-effect-chain") return;

      if (await insertEffects(drop, target.targetId, payload, target.index) && drop.isOpen()) input.openEffectsForTarget(target.targetId);

      return;
    }

    if (await dropOnTrack(drop, target.trackId, payload) && drop.isOpen()) input.openEffectsForTarget(target.trackId, placed);
  };

  // One at a time: the steps a drop collects must be its own.
  const inOrder = createSerialQueue();

  return tracked(input.trackEdit, async (payload: BrowserDragPayload, target: BrowserDropTarget) => {
    const actions = input.deviceInsertActions();

    if (!actions) return;
    const projectId = input.projectId();
    const generation = input.mountedProjectGeneration();
    const drop: Drop = { projectId, actions, isOpen: () => input.projectId() === projectId && input.mountedProjectGeneration() === generation };

    try {
      await inOrder(() => run(drop, payload, target));
    } catch (error) {
      input.notify("Device not added", error instanceof Error ? error.message : "The device could not be saved.");
    }
  });
}
