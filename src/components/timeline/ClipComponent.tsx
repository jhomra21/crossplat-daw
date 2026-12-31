import { nameMaxLength } from "@daw-browser/control";
import {
  type Component,
  createEffect,
  createMemo,
  createSignal,
  mapArray,
  Show,
  untrack,
} from "solid-js";

import { useAppPreferences } from "~/context/app-preferences";
import { useClipWaveformViewModel } from "~/hooks/useClipWaveformViewModel";
import {
  incrementPerformanceBenchmarkCounter,
  measurePerformanceBenchmark,
} from "~/lib/performance-benchmark-telemetry";
import { clipAppearance } from "~/lib/clip-appearance";
import { createClipAtOrigin } from "~/lib/clip-at-origin";
import { resolveClipColor } from "~/lib/clip-color";
import { barIndexAtTime } from "~/lib/musical-time-format";
import { isEventFromDomDescendant } from "~/lib/pointer-event-target";
import { isPrimaryPress } from "~/lib/runtime";
import {
  getTimelineClipViewportSlice,
  type DrawnTimelineWindow,
  type TimelineViewportRange,
} from "~/lib/timeline-viewport-geometry";
import { cn } from "~/lib/utils";
import type { TimeSignature, Track } from "@daw-browser/timeline-core/types";
import type { RuntimeClip } from "~/lib/timeline-runtime-types";
import type { AudioPcmSourceResolver } from "~/lib/audio-pcm-source-resolver";
import type { ClipFades } from "@daw-browser/timeline-core/clip-fades";
import ClipFadeOverlay, {
  createFadeOverlayInput,
  stabilizeFadeOverlayInput,
  type ClipFadeCrossfade,
  type FadeOverlayInput,
} from "./ClipFadeOverlay";
import type { ClipRangeOverlap } from "~/lib/timeline-range-selection";
import type { TimelineGridIntervals } from "~/lib/timeline-view";
import TimelineContextMenu, { type TimelineContextMenuItem } from "./context-menu/timeline-context-menu";
import type { ClipCanvas } from "./clip-canvas";
import {
  CLIP_BORDER_PX,
  CLIP_CONTENT_HEIGHT_PX,
  CLIP_HEIGHT_PX,
  CLIP_TITLE_HEADER_H,
  paintClipContent,
  waveformOutline,
} from "./clip-content-painter";
import { isClipMovePress } from "./clip-gesture-target";
import type { TimelineRenameModel } from "./create-timeline-rename";
import { RenameInput } from "./RenameInput";

export type ClipContextMenuActions = {
  selectClip: (trackId: Track["id"], clipId: string) => void;
  duplicateSelectedClips: () => void;
  deleteSelectedClips: () => void;
  // Splits the clip at the insert marker, which must lie strictly inside it.
  splitClip: (clipId: string) => void;
  canSplitClip: (clipId: string) => boolean;
  // Consolidates the selection this clip belongs to; the reason says why it is refused.
  consolidate: { enabled: boolean; reason: string | undefined; run: () => void };
  // Rename: the menu entry that opens the clip's name editor, and the editor's state.
  rename: TimelineRenameModel;
};

type ClipComponentProps = {
  clip: RuntimeClip;
  trackId: Track["id"];
  trackName: string;
  isSelected: boolean;
  trackMuted: boolean;
  // Roving tab stop: exactly one clip in the arrangement is reachable with Tab.
  isTabStop: boolean;
  onPointerDown: (
    trackId: Track["id"],
    clipId: string,
    e: PointerEvent,
  ) => void;
  onPointerUp: (trackId: Track["id"], clipId: string, e: PointerEvent) => void;
  onResizeStart: (
    trackId: Track["id"],
    clipId: string,
    edge: "left" | "right",
    e: PointerEvent,
  ) => void;
  onDblClick?: (trackId: Track["id"], clipId: string) => void;
  contextMenu: ClipContextMenuActions;
  onRetryMedia: (clipId: string) => void;
  onReplaceMedia: (trackId: Track["id"], clipId: string) => void;
  onRemoveMissingMedia: (trackId: Track["id"], clipId: string) => void;
  // Why the last playback left this clip out, when it did; shown quietly on the clip.
  unplayableReason?: string;
  resolveAudioSource: AudioPcmSourceResolver;
  bpm: number;
  timeSignature: TimeSignature;
  pixelsPerSecond: number;
  // The lane grid's divisions at this zoom, absent when the grid is off; the clip body repeats them as faint lines.
  gridIntervals?: TimelineGridIntervals;
  mounted: DrawnTimelineWindow;
  // What the runway holds; a clip reaching past it is cut there.
  runwayRange: TimelineViewportRange;
  timeToX: (timeSec: number) => number;
  devicePixelRatio: number;
  canvas: ClipCanvas;
  // The clip's place on the canvas, and in the lane that holds its element: they differ while it is dragged over another lane.
  canvasTopPx: number;
  topPx: number;
  // It is being dragged, so it lies over every other clip.
  lifted: boolean;
  paintOrder: number;
  waveformVisible?: boolean;
  rangeOverlap: ClipRangeOverlap | null;
  canEditFades: () => boolean;
  crossfade?: ClipFadeCrossfade;
  onCommitFades: (clipId: string, fades: ClipFades, baseline: ClipFades) => void;
};

const MIN_CLIP_PX = 1;
const GHOST_OPACITY = 0.6;
const SLICE_BLOCK_PX = 512;
const DOUBLE_TAP_MS = 700;
const DOUBLE_TAP_DISTANCE_PX = 8;
const SELECTED_TAP_MS = 700;

type ClipTapState = { key: string; at: number; x: number; y: number; pointerType: string };

type ClipOpenState = { key: string; at: number };

// Native dblclick can be lost when selection remounts the clip; keep the tap window outside the component.
let lastClipTap:
  | ClipTapState
  | undefined;

let lastClipDoubleOpen:
  | ClipOpenState
  | undefined;

// Modifier clicks select only: they never arm a double-tap or open the clip.
const isModifiedClipPress = (event: Pick<MouseEvent, "shiftKey" | "ctrlKey" | "metaKey">) =>
  event.shiftKey || event.ctrlKey || event.metaKey;

const ClipComponent: Component<ClipComponentProps> = (props) => {
  const appPreferences = useAppPreferences();
  let titleBarRef: HTMLDivElement | undefined;

  let selectedTapStart:
    | { x: number; y: number; at: number }
    | undefined;

  let bodyPressStart: { x: number; y: number } | undefined;
  const [hovered, setHovered] = createSignal(false);

  const renderSlice = createMemo(() => getTimelineClipViewportSlice({
    clipStartSec: props.clip.startSec,
    clipDurationSec: props.clip.duration,
    visibleRange: props.runwayRange,
    pixelsPerSecond: props.pixelsPerSecond,
  }));

  const renderStartSec = () => renderSlice()?.startSec ?? props.clip.startSec;
  const renderEndSec = () => renderSlice()?.endSec ?? props.clip.startSec;

  const clipWidthPx = () =>
    Math.max(
      MIN_CLIP_PX,
      Math.ceil(Math.max(0, renderEndSec() - renderStartSec()) * props.pixelsPerSecond),
    );

  const hasLeftBoundary = () => renderSlice()?.hasLeftBoundary === true;
  const hasRightBoundary = () => renderSlice()?.hasRightBoundary === true;

  // The part of the clip that is drawn, in seconds from the clip's start: whole blocks, so most window moves leave it as it is.
  const paintSlice = createMemo(() => {
    const { clip, mounted, pixelsPerSecond } = props;
    const blockSec = SLICE_BLOCK_PX / pixelsPerSecond;
    const startSec = Math.max(0, Math.floor((mounted.startSec - clip.startSec) / blockSec)) * blockSec;
    const endSec = Math.min(clip.duration, Math.ceil((mounted.endSec - clip.startSec) / blockSec) * blockSec);

    return endSec > startSec ? { startSec, endSec, widthPx: (endSec - startSec) * pixelsPerSecond } : null;
  }, { equals: (a, b) => a?.startSec === b?.startSec && a?.endSec === b?.endSec && a?.widthPx === b?.widthPx });

  const sliceLeftPx = () => Math.round((paintSlice()?.startSec ?? 0) * props.pixelsPerSecond);

  // The view can pass the clip's start before the window is drawn again, and the name then stays at the view's edge.
  // Not in a row that is out of sight: every sticky name costs the browser a layer.
  const nameFollowsView = createMemo(() => props.waveformVisible !== false && props.clip.startSec < props.mounted.viewStartMaxSec);

  const handleWidthPx = () =>
    clipWidthPx() < 18 ? 2 : clipWidthPx() < 28 ? 3 : 6;

  const isGhost = () => props.clip.id.startsWith("__dup_preview:");

  const clipContentColor = createMemo(() => resolveClipColor(
    props.clip.color,
    appPreferences.appearance.themeTokens(),
  ));

  const appearance = createMemo(() => clipAppearance(clipContentColor(), {
    selected: props.isSelected,
    muted: props.trackMuted,
    hovered: hovered() && !props.isSelected && !isGhost(),
  }));

  const createCurrentFadeOverlayInput = () => createFadeOverlayInput({
    ...props.clip,
    sliceStartSec: renderStartSec() - props.clip.startSec,
    sliceDurationSec: Math.max(0, renderEndSec() - renderStartSec()),
  });

  const fadeOverlayInput = createMemo(
    (previous: FadeOverlayInput | undefined) => {
      const next = createCurrentFadeOverlayInput();

      return previous ? stabilizeFadeOverlayInput(previous, next) : next;
    },
  );

  const waveform = useClipWaveformViewModel({
    clip: createClipAtOrigin(() => props.clip),
    cssWidthPx: () => paintSlice()?.widthPx ?? 1,
    projectBpm: () => props.bpm,
    resolveAudioSource: () => props.resolveAudioSource,
    visibleRange: () => paintSlice() ?? { startSec: 0, endSec: 0 },
    priorityRange: () => paintSlice() ?? { startSec: 0, endSec: 0 },
    waveformVisible: () => props.waveformVisible !== false,
    blocks: { widthPx: SLICE_BLOCK_PX, originPx: sliceLeftPx },
    backingPixelsPerCssPixel: () => props.devicePixelRatio,
  });

  const overlapProjection = createMemo(() => {
    const overlap = props.rangeOverlap;

    if (!overlap) return null;
    const sliceStart = renderStartSec() - props.clip.startSec;
    const left = Math.max(0, (overlap.offsetSec - sliceStart) * props.pixelsPerSecond);

    const right = Math.min(
      clipWidthPx(),
      (overlap.offsetSec + overlap.durationSec - sliceStart) * props.pixelsPerSecond,
    );

    return { left, width: Math.max(0, right - left) };
  });

  const renaming = () => {
    const editing = props.contextMenu.rename.editing();

    return editing?.kind === "clip" && editing.id === props.clip.id;
  };

  const openClip = () => props.onDblClick?.(props.trackId, props.clip.id);
  const selectClipForMenu = () => props.contextMenu.selectClip(props.trackId, props.clip.id);

  const contextMenuItems = (): TimelineContextMenuItem[] => {
    const items: TimelineContextMenuItem[] = [
      { kind: "label", label: props.clip.name },
      { kind: "item", label: props.clip.midi ? "Open MIDI editor" : "Open sample editor", onSelect: openClip },
      { kind: "item", label: "Rename", shortcut: "⌘R", onSelect: () => props.contextMenu.rename.begin({ kind: "clip", id: props.clip.id }) },
      { kind: "separator" },
      {
        kind: "item",
        label: props.contextMenu.canSplitClip(props.clip.id) ? "Split" : "Split (insert marker is not inside this clip)",
        shortcut: "⌘E",
        disabled: !props.contextMenu.canSplitClip(props.clip.id),
        onSelect: () => props.contextMenu.splitClip(props.clip.id),
      },
      {
        kind: "item",
        label: props.contextMenu.consolidate.reason ? `Consolidate (${props.contextMenu.consolidate.reason})` : "Consolidate",
        shortcut: "⌘J",
        disabled: !props.contextMenu.consolidate.enabled,
        onSelect: props.contextMenu.consolidate.run,
      },
      {
        kind: "item",
        label: "Duplicate",
        shortcut: "⌘D",
        onSelect: props.contextMenu.duplicateSelectedClips,
      },
      {
        kind: "item",
        label: "Delete",
        shortcut: "⌫",
        onSelect: props.contextMenu.deleteSelectedClips,
      },
    ];

    if (mediaStatusLabel()) {
      items.push(
        { kind: "separator" },
        {
          kind: "item",
          label: "Retry media",
          onSelect: () => props.onRetryMedia(props.clip.id),
        },
        {
          kind: "item",
          label: "Replace media",
          onSelect: () => props.onReplaceMedia(props.trackId, props.clip.id),
        },
        {
          kind: "item",
          label: "Remove missing media clip",
          onSelect: () => props.onRemoveMissingMedia(props.trackId, props.clip.id),
        },
      );
    }

    return items;
  };

  const mediaStatusLabel = () => {
    if (props.clip.mediaStatus === "permission-denied") return "Permission needed";

    if (props.clip.mediaStatus === "missing") return "Missing media";

    return null;
  };

  const openFromDoubleTap = () => {
    const now = performance.now();
    const key = `${props.trackId}:${props.clip.id}`;

    if (
      lastClipDoubleOpen?.key === key &&
      now - lastClipDoubleOpen.at < DOUBLE_TAP_MS
    ) return;
    lastClipDoubleOpen = { key, at: now };
    props.onDblClick?.(props.trackId, props.clip.id);
  };

  const isDoubleTap = (event: PointerEvent) => {
    const now = performance.now();
    const previous = lastClipTap;
    const key = `${props.trackId}:${props.clip.id}`;
    lastClipTap = {
      key,
      at: now,
      x: event.clientX,
      y: event.clientY,
      pointerType: event.pointerType,
    };

    if (
      !previous ||
      previous.key !== key ||
      previous.pointerType !== event.pointerType
    ) return false;

    if (now - previous.at > DOUBLE_TAP_MS) return false;

    return (
      Math.abs(event.clientX - previous.x) <= DOUBLE_TAP_DISTANCE_PX &&
      Math.abs(event.clientY - previous.y) <= DOUBLE_TAP_DISTANCE_PX
    );
  };

  // Memos, because the clip is a new object after every edit of its track and an outline is costly.
  const clipDuration = createMemo(() => props.clip.duration);
  const clipFades = createMemo(() => props.clip.fades);

  const waveformOutlines = mapArray(waveform.segments, (segment) => createMemo(() => waveformOutline({
    segment,
    duration: clipDuration(),
    fades: clipFades(),
    scaleY: props.devicePixelRatio,
  })));

  // One path, because blocks filled one by one would show a seam where they meet.
  const waveformPath = createMemo(() => {
    const outlines = waveformOutlines();

    if (outlines.length === 0) return undefined;
    const path = new Path2D();

    for (const outline of outlines) path.addPath(outline());

    return path;
  });

  const contentRect = () => {
    const slice = paintSlice();

    if (!slice || props.waveformVisible === false || mediaStatusLabel()) return null;

    return {
      leftPx: props.timeToX(props.clip.startSec) + slice.startSec * props.pixelsPerSecond + CLIP_BORDER_PX,
      topPx: props.canvasTopPx + CLIP_BORDER_PX + CLIP_TITLE_HEADER_H,
      widthPx: Math.max(0, slice.widthPx - 2 * CLIP_BORDER_PX),
      heightPx: CLIP_CONTENT_HEIGHT_PX,
    };
  };

  const repaintContent = untrack(() => props.canvas).add({
    rect: contentRect,
    order: () => props.paintOrder,
    paint: (ctx) => {
      const slice = paintSlice();

      if (!slice) return;
      incrementPerformanceBenchmarkCounter("waveform.raster-calls");

      if (isGhost()) ctx.globalAlpha = GHOST_OPACITY;

      const content = {
        clip: props.clip,
        bpm: props.bpm,
        pixelsPerSecond: props.pixelsPerSecond,
        slice,
        gridIntervals: props.gridIntervals,
        appearance: appearance(),
        waveformLayout: waveform.layout(),
        waveformPath: waveformPath(),
        sliceLeftPx: sliceLeftPx(),
      };

      measurePerformanceBenchmark("waveform.raster", () => paintClipContent(ctx, content));
    },
  });

  createEffect(
    () => {
      void contentRect();
      void props.paintOrder;
      void props.clip;
      void appearance();
      void props.bpm;
      void props.gridIntervals;
      void waveformPath();
    },
    () => repaintContent(),
  );

  const clipElement = (
    <div
      class={cn("group absolute select-none outline-none", isGhost() && "z-20 pointer-events-none")}
      style={{
        top: `${props.topPx}px`,
        left: `${props.timeToX(renderStartSec())}px`,
        width: `${clipWidthPx()}px`,
        height: `${CLIP_HEIGHT_PX}px`,
        opacity: isGhost() ? GHOST_OPACITY : undefined,
        "--clip-body": appearance().body,
        "--clip-content": appearance().content,
        "--clip-fade-shade": appearance().fadeShade,
      }}
      role="button"
      aria-label={`${props.clip.name}, ${props.trackName}, bar ${barIndexAtTime(props.clip.startSec, props.bpm, props.timeSignature) + 1}`}
      aria-pressed={props.isSelected ? "true" : "false"}
      tabindex={props.isTabStop ? 0 : -1}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={(e) => {
        // Keyboard focus selects like a plain click; pointer focus is already handled by the press.
        if (!props.isSelected && e.currentTarget.matches(":focus-visible")) selectClipForMenu();
      }}
      onKeyDown={(e) => {
        if (e.key !== "Enter" || e.target !== e.currentTarget || isModifiedClipPress(e)) return;
        e.preventDefault();
        e.stopPropagation();
        openFromDoubleTap();
      }}
      onPointerDown={(e) => {
        if (!isEventFromDomDescendant(e)) return;

        if (!isPrimaryPress(e)) {
          e.stopPropagation();
          selectedTapStart = undefined;

          return;
        }

        const modified = isModifiedClipPress(e);

        // A modified press must not leave a stale tap that turns the next plain click into a double-tap.
        if (modified) lastClipTap = undefined;

        if (!modified && (e.detail >= 2 || isDoubleTap(e))) {
          e.stopPropagation();
          e.preventDefault();
          selectedTapStart = undefined;
          openFromDoubleTap();

          return;
        }

        const startsClipMove = isClipMovePress(
          e.composedPath().filter((target) => target !== undefined),
          titleBarRef,
          clipWidthPx(),
          CLIP_HEIGHT_PX,
        );

        if (!startsClipMove) {
          selectedTapStart = undefined;
          bodyPressStart = { x: e.clientX, y: e.clientY };

          return;
        }

        bodyPressStart = undefined;
        selectedTapStart = props.isSelected && !modified
          ? { x: e.clientX, y: e.clientY, at: performance.now() }
          : undefined;
        props.onPointerDown(props.trackId, props.clip.id, e);
      }}
      onDblClick={(e) => {
        if (!isEventFromDomDescendant(e)) return;

        if (isModifiedClipPress(e)) return;
        e.stopPropagation();
        e.preventDefault();
        openFromDoubleTap();
      }}
      onPointerUp={(e) => {
        if (!isEventFromDomDescendant(e)) return;

        if (!isPrimaryPress(e)) {
          e.stopPropagation();
          selectedTapStart = undefined;

          return;
        }

        const bodyStart = bodyPressStart;
        bodyPressStart = undefined;

        if (
          !bodyStart ||
          (Math.abs(e.clientX - bodyStart.x) <= 4 &&
            Math.abs(e.clientY - bodyStart.y) <= 4)
        ) {
          props.onPointerUp(props.trackId, props.clip.id, e);
        }

        const start = selectedTapStart;
        selectedTapStart = undefined;

        if (!start) return;

        if (performance.now() - start.at > SELECTED_TAP_MS) return;

        if (
          Math.abs(e.clientX - start.x) > DOUBLE_TAP_DISTANCE_PX ||
          Math.abs(e.clientY - start.y) > DOUBLE_TAP_DISTANCE_PX
        ) return;
        openFromDoubleTap();
      }}
      title={`${props.clip.name}`}
      data-timeline-clip="1"
      data-timeline-clip-id={props.clip.id}
    >
      <div
        data-clip-body="true"
        class={cn(
          "absolute inset-0 overflow-clip border group-focus-visible:outline-auto",
          props.lifted ? "z-20" : "z-19",
          isGhost() ? "border-dashed" : props.isSelected && "ring-1 ring-blue-400/80",
        )}
        style={{ "background-color": appearance().body, "border-color": appearance().border }}
      >
        <Show when={!props.isSelected && overlapProjection()}>
          {(overlap) => (
            <div
              class="absolute inset-y-0 bg-timeline-background"
              style={{ left: `${overlap().left}px`, width: `${overlap().width}px` }}
            >
              <div class="absolute inset-0 bg-blue-500/25" />
            </div>
          )}
        </Show>
      </div>
      <div
        ref={(element) => (titleBarRef = element)}
        class={cn(
          "absolute inset-x-px top-px flex cursor-grab touch-none border-b",
          // The name editor may be wider than a short clip, so it is not cut and sits above its neighbours.
          renaming() ? "z-24" : props.lifted ? "z-20 overflow-clip" : "z-19 overflow-clip",
        )}
        data-clip-title-bar="true"
        style={{
          height: `${CLIP_TITLE_HEADER_H}px`,
          "background-color": appearance().header,
          "border-color": appearance().separator,
          color: appearance().text,
        }}
      >
        <Show
          when={renaming()}
          fallback={(
            <div class={cn("max-w-[min(100%,var(--timeline-view-width))] shrink-0 truncate p-1 text-xs leading-none", nameFollowsView() && "sticky left-px")}>
              {props.clip.name}
            </div>
          )}
        >
          <RenameInput
            name={props.clip.name}
            label="Clip name"
            maxLength={nameMaxLength}
            class="sticky left-0.5 m-0.5 h-4 w-[calc(min(100%,var(--timeline-view-width))-4px)] min-w-32 border border-primary bg-timeline-surface px-1 text-xs leading-none text-foreground outline-none"
            onDone={(name) => void props.contextMenu.rename.finish({ kind: "clip", id: props.clip.id }, name)}
          />
        </Show>
        <Show when={props.unplayableReason !== undefined}>
          <span
            data-clip-unplayable="true"
            title={props.unplayableReason}
            class="sticky right-0 ml-auto flex h-full select-none items-center px-1 text-[10px] leading-none opacity-70"
            style={{ "background-color": appearance().header }}
          >
            Silent
          </span>
        </Show>
      </div>
      {/* Above the canvas with the waveforms (z-21) and below the loop region and the playhead (z-25). It paints nothing at rest, but the browser
          keeps a layer for it, so it is left out where nobody can see or focus anything in it. */}
      <div class={["pointer-events-none absolute inset-px z-22 overflow-clip", { invisible: props.waveformVisible === false && !props.isSelected && !mediaStatusLabel() }]}>
      <Show when={hasLeftBoundary() && clipWidthPx() >= 8}>
        <div
          class="pointer-events-auto absolute inset-y-0 left-0 z-20 flex cursor-ew-resize items-center justify-center select-none text-xs text-foreground/80"
          style={{ width: `${handleWidthPx()}px` }}
          onPointerDown={(e) => {
            e.stopPropagation();

            if (!isPrimaryPress(e)) return;
            props.onResizeStart(props.trackId, props.clip.id, "left", e);
          }}
        >
          <span class="opacity-0 group-hover:opacity-100 pointer-events-none">[</span>
        </div>
      </Show>
      <Show when={hasRightBoundary() && clipWidthPx() >= 8}>
        <div
          class="pointer-events-auto absolute inset-y-0 right-0 z-20 flex cursor-ew-resize items-center justify-center select-none text-xs text-foreground/80"
          style={{ width: `${handleWidthPx()}px` }}
          onPointerDown={(e) => {
            e.stopPropagation();

            if (!isPrimaryPress(e)) return;
            props.onResizeStart(props.trackId, props.clip.id, "right", e);
          }}
        >
          <span class="opacity-0 group-hover:opacity-100 pointer-events-none">]</span>
        </div>
      </Show>
      <ClipFadeOverlay
        clip={fadeOverlayInput()}
        clipName={props.clip.name}
        clipSelected={props.isSelected}
        revealed={hovered() || props.isSelected}
        bpm={props.bpm}
        timeSignature={props.timeSignature}
        canEdit={() => props.canEditFades()}
        crossfade={props.crossfade}
        onCommit={(fades, baseline) => props.onCommitFades(props.clip.id, fades, baseline)}
      />
        <Show when={!props.isSelected && overlapProjection()}>
          {(overlap) => (
            <div
              class="absolute inset-y-0 z-20 border-x border-blue-400"
              style={{ left: `${overlap().left}px`, width: `${overlap().width}px` }}
            >
              <div class="absolute inset-x-0 top-0 bg-blue-500/25" style={{ height: `${CLIP_TITLE_HEADER_H}px` }} />
            </div>
          )}
        </Show>
      {mediaStatusLabel() && (
        <div
          class="pointer-events-auto absolute inset-0 z-30 flex items-center bg-red-950/75 px-2 text-[10px] font-semibold uppercase tracking-wide text-red-100"
          onPointerDown={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
        >
          <div class="sticky inset-x-0 mx-auto flex items-center gap-1">
          <span>{mediaStatusLabel()}</span>
          <button
            class="border border-red-300/40 px-1 py-0.5 text-[9px] text-red-50 hover:bg-red-300/20"
            onClick={(event) => {
              event.stopPropagation();
              props.onRetryMedia(props.clip.id);
            }}
          >
            Retry
          </button>
          <button
            class="border border-red-300/40 px-1 py-0.5 text-[9px] text-red-50 hover:bg-red-300/20"
            onClick={(event) => {
              event.stopPropagation();
              props.onReplaceMedia(props.trackId, props.clip.id);
            }}
          >
            Replace
          </button>
          <button
            class="border border-red-300/40 px-1 py-0.5 text-[9px] text-red-50 hover:bg-red-300/20"
            onClick={(event) => {
              event.stopPropagation();
              props.onRemoveMissingMedia(props.trackId, props.clip.id);
            }}
          >
            Remove
          </button>
          </div>
        </div>
      )}
      </div>
    </div>
  );

  return (
    <TimelineContextMenu items={contextMenuItems} onOpenChange={(open) => { if (open && !props.isSelected) selectClipForMenu(); }}>
      {clipElement}
    </TimelineContextMenu>
  );
};

export default ClipComponent;
