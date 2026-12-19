import { createEffect, createSignal, createStore, onCleanup, type Accessor } from "solid-js";
import type { TrackStereoLevels } from "@daw-browser/audio-engine/audio-engine";
import { framePainter } from "~/lib/frame-loop";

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
// Levels go into plain fields and the bars paint from the shared frame loop, which a report requests only when it moved a level, so
// a batch re-renders nothing and a silent or held project requests no frame. The clip lights are signals: a clip is an event and changes rarely. Both forget tracks that are gone.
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

  const frames = framePainter(() => {
    for (const { read, paint } of painters) paint(read());
  });

  const setLevels = (levels: TrackStereoLevels, left: number, right: number) => {
    if (levels.left === left && levels.right === right) return false;

    levels.left = left;
    levels.right = right;

    return true;
  };

  const watch = (read: () => TrackStereoLevels): MeterWatch => (paint) => {
    const painter = { read, paint };

    painters.add(painter);
    paint(read());

    return () => { painters.delete(painter); };
  };

  onCleanup(frames.stop);

  createEffect(
    () => sidebar(),
    (model) => model.subscribeTrackLevels((levelsByTrackId) => {
      setClippedTracks((clipped) => {
        for (const [trackId, levels] of levelsByTrackId) {
          if (levels.clipped) clipped[trackId] = true;
        }
      });

      let moved = false;

      for (const [trackId, levels] of levelsByTrackId) {
        const left = trackLevel(levels.left);
        const right = trackLevel(levels.right);
        const current = trackLevels.get(trackId);

        if (current) {
          moved = setLevels(current, left, right) || moved;
        } else {
          trackLevels.set(trackId, { left, right });
          moved ||= left !== 0 || right !== 0;
        }
      }

      if (moved) frames.invalidate();
    }),
  );

  createEffect(
    () => sidebar(),
    (model) => model.subscribeMasterLevels((levels) => {
      if (levels.clipped) setMasterClipped(true);

      if (setLevels(master, clampUnit(levels.left), clampUnit(levels.right))) frames.invalidate();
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
