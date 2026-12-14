import { createEffect, createMemo, type Accessor, type Setter } from "solid-js";
import type { useTimelineViewport } from "~/hooks/useTimelineViewport";
import { incrementPerformanceBenchmarkCounter } from "~/lib/performance-benchmark-telemetry";

export const useTimelineFollow = (input: {
  preferences: {
    follow: Accessor<boolean>;
    setFollow: (enabled: boolean) => void;
  };
  viewport: ReturnType<typeof useTimelineViewport>;
  playback: {
    isPlaying: Accessor<boolean>;
    playheadSec: Accessor<number>;
  };
  gestureActive: Accessor<boolean>;
  followPaused: Accessor<boolean>;
  setFollowPaused: Setter<boolean>;
  pixelsPerSecond: Accessor<number>;
}) => {
  createEffect(
    () => input.gestureActive(),
    (gestureActive) => {
      if (gestureActive) input.setFollowPaused(true);
    },
  );
  createEffect(
    () => input.playback.isPlaying(),
    (isPlaying) => {
      if (!isPlaying) input.setFollowPaused(false);
    },
  );

  // The view's right edge is the start plus the usable width over the scale; visibleRange clamps it to the project's end.
  const playheadOutsideView = createMemo(() => {
    if (!input.preferences.follow() || input.followPaused() || !input.playback.isPlaying()) return false;
    const startSec = input.viewport.visibleRange().startSec;
    const endSec = startSec + input.viewport.usableWidth() / Math.max(1e-9, input.pixelsPerSecond());
    const playhead = input.playback.playheadSec();

    return endSec > startSec && (playhead < startSec || playhead >= endSec);
  });

  // The apply runs once per crossing, so it reads the playhead and the duration as they are now.
  createEffect(playheadOutsideView, (outside) => {
    if (!outside) return;

    incrementPerformanceBenchmarkCounter("timeline.follow-page-turns");
    input.viewport.setVisibleStart(Math.max(0, input.playback.playheadSec() - input.viewport.visibleDurationSec() * 0.1));
  });

  return {
    toggle: () => {
      input.preferences.setFollow(!input.preferences.follow());
      input.setFollowPaused(false);
    },
  };
};
