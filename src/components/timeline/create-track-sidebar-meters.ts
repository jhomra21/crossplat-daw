import { createEffect, createSignal, createStore, onCleanup, type Accessor } from "solid-js";
import type { TrackStereoLevels } from "@daw-browser/audio-engine/audio-engine";
import { subscribeFrame } from "~/lib/frame-loop";

export const clampUnit = (value: number) => Math.max(0, Math.min(1, value));

// What a meter's painter is given each frame, and how a meter asks for it: the watch paints once now, then on every frame the
// levels are moving, and the returned function stops it.
export type MeterWatch = (paint: (levels: TrackStereoLevels) => void) => () => void;

// A track level under the floor reads as silence.
const METER_SILENCE_FLOOR = 0.005;

const silent: TrackStereoLevels = { left: 0, right: 0 };

const trackLevel = (value: number) => {
  const clamped = clampUnit(value);

  return clamped > METER_SILENCE_FLOOR ? clamped : 0;
};

// The track and master meter levels, and their clip lights: a clipped frame latches its row's light until the user resets it.
// Levels go into plain fields and the bars paint from the shared frame loop, which runs only while a report is arriving, so a
// batch re-renders nothing. The clip lights are signals: a clip is an event and changes rarely. Both forget tracks that are gone.
export const createTrackSidebarMeters = (sidebar: Accessor<{
  allTracks: readonly { id: string }[];
  subscribeTrackLevels: (listener: (levels: ReadonlyMap<string, TrackStereoLevels>) => void) => () => void;
  subscribeMasterLevels: (listener: (levels: TrackStereoLevels) => void) => () => void;
}>) => {
  const trackLevels = new Map<string, TrackStereoLevels>();
  const master: TrackStereoLevels = { left: 0, right: 0 };
  const painters = new Set<{ read: () => TrackStereoLevels; paint: (levels: TrackStereoLevels) => void }>();
  const [clippedTracks, setClippedTracks] = createStore<Record<string, boolean>>({});
  const [masterClipped, setMasterClipped] = createSignal(false);
  let reported = false;
  let stopFrames: (() => void) | undefined;

  // A frame after the last report paints it, and the loop stops one frame later, so a bar never rests short of its final level.
  const tick = () => {
    const moving = reported;

    reported = false;

    for (const { read, paint } of painters) paint(read());

    if (moving) return;
    stopFrames?.();
    stopFrames = undefined;
  };

  const wake = () => {
    reported = true;
    stopFrames ??= subscribeFrame(tick);
  };

  const watch = (read: () => TrackStereoLevels): MeterWatch => (paint) => {
    const painter = { read, paint };

    painters.add(painter);
    paint(read());

    return () => { painters.delete(painter); };
  };

  onCleanup(() => stopFrames?.());

  createEffect(
    () => sidebar(),
    (model) => model.subscribeTrackLevels((levelsByTrackId) => {
      setClippedTracks((clipped) => {
        for (const [trackId, levels] of levelsByTrackId) {
          if (levels.clipped) clipped[trackId] = true;
        }
      });

      for (const [trackId, levels] of levelsByTrackId) {
        const current = trackLevels.get(trackId);

        if (current) {
          current.left = trackLevel(levels.left);
          current.right = trackLevel(levels.right);
        } else {
          trackLevels.set(trackId, { left: trackLevel(levels.left), right: trackLevel(levels.right) });
        }
      }

      wake();
    }),
  );

  createEffect(
    () => sidebar(),
    (model) => model.subscribeMasterLevels((levels) => {
      if (levels.clipped) setMasterClipped(true);
      master.left = clampUnit(levels.left);
      master.right = clampUnit(levels.right);
      wake();
    }),
  );

  createEffect(
    () => new Set<string>(sidebar().allTracks.map((track) => track.id)),
    (trackIds) => {
      for (const trackId of trackLevels.keys()) {
        if (!trackIds.has(trackId)) trackLevels.delete(trackId);
      }

      setClippedTracks((current) => {
        for (const trackId of Object.keys(current)) {
          if (!trackIds.has(trackId)) delete current[trackId];
        }
      });
    },
  );

  return {
    watchTrack: (trackId: string) => watch(() => trackLevels.get(trackId) ?? silent),
    watchMaster: watch(() => master),
    clippedTracks,
    masterClipped,
    resetTrackClip: (trackId: string) => setClippedTracks((clipped) => { clipped[trackId] = false; }),
    resetMasterClip: () => setMasterClipped(false),
  };
};
