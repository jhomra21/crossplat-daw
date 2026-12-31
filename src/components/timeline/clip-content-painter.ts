import { DEFAULT_BPM } from "@daw-browser/timeline-core/project-defaults";
import {
  normalizeClipFades,
  normalizedFadeGainAtClipTime,
  type ClipFades,
} from "@daw-browser/timeline-core/clip-fades";
import { drawWaveformSignal } from "@daw-browser/waveforms/draw-waveform-signal";
import type { WaveformPainterContext } from "@daw-browser/waveforms/types";
import type { ClipWaveformSegment, useClipWaveformViewModel } from "~/hooks/useClipWaveformViewModel";
import type { clipAppearance } from "~/lib/clip-appearance";
import { getMidiPreviewNoteLayout, getVisibleMidiNoteProjection } from "~/lib/timeline-midi-rendering";
import type { RuntimeClip } from "~/lib/timeline-runtime-types";
import { LANE_HEIGHT } from "~/lib/timeline-utils";
import type { TimelineGridIntervals } from "~/lib/timeline-view";
import { resolveWaveformPaintStyle } from "~/lib/waveform-style";

export const CLIP_BORDER_PX = 1;
export const CLIP_TITLE_HEADER_H = 20;
export const CLIP_HEIGHT_PX = LANE_HEIGHT - 1;

// The content starts below the title bar and ends at the clip's border.
export const CLIP_CONTENT_HEIGHT_PX = CLIP_HEIGHT_PX - 2 * CLIP_BORDER_PX - CLIP_TITLE_HEADER_H;

const NOTES_PAD_Y = 6;
const AUDIO_WAVEFORM_PADDING_Y = 4;

type ClipContent = {
  clip: RuntimeClip;
  bpm: number;
  pixelsPerSecond: number;
  // The part of the clip that is drawn, in seconds from the clip's start. It starts a whole number of pixels after the clip, so a sound falls into the same columns wherever the view is.
  slice: { startSec: number; endSec: number; widthPx: number };
  // The lane grid's divisions, absent when the grid is off; the clip body repeats them as faint lines.
  gridIntervals: TimelineGridIntervals | undefined;
  appearance: ReturnType<typeof clipAppearance>;
  waveformLayout: ReturnType<ReturnType<typeof useClipWaveformViewModel>["layout"]>;
  // From the clip's start; the slice begins this many pixels into it.
  waveformPath: Path2D | undefined;
  sliceLeftPx: number;
};

// The same absolute times as the lane grid (GridOverlay): the content starts one border pixel inside the clip.
const paintGridLines = (ctx: CanvasRenderingContext2D, { clip, gridIntervals, slice, pixelsPerSecond, appearance }: ClipContent) => {
  if (!gridIntervals) return;
  const originSec = clip.startSec + slice.startSec;
  ctx.fillStyle = appearance.grid;

  for (const stepSec of [gridIntervals.minorSec, gridIntervals.majorSec]) {
    for (let k = Math.ceil(originSec / stepSec); ; k++) {
      const x = Math.round((k * stepSec - originSec) * pixelsPerSecond - CLIP_BORDER_PX);

      if (x >= slice.widthPx) break;

      if (x >= 0) ctx.fillRect(x, 0, 1, CLIP_CONTENT_HEIGHT_PX);
    }
  }
};

const paintNotes = (ctx: CanvasRenderingContext2D, content: ClipContent, notes: NonNullable<RuntimeClip["midi"]>["notes"]) => {
  const { clip, slice, bpm, appearance } = content;
  let minPitch = Infinity;
  let maxPitch = -Infinity;

  for (const note of notes) {
    minPitch = Math.min(minPitch, note.pitch);
    maxPitch = Math.max(maxPitch, note.pitch);
  }

  const { noteHeightPx, noteTopPx } = getMidiPreviewNoteLayout({
    minPitch,
    maxPitch,
    innerHeightPx: Math.max(1, CLIP_HEIGHT_PX - 2 * NOTES_PAD_Y),
  });

  const windowDurationSec = Math.max(1e-6, slice.endSec - slice.startSec);
  const xAt = (timeSec: number) => Math.max(0, Math.min(slice.widthPx, Math.floor(((timeSec - slice.startSec) / windowDurationSec) * slice.widthPx)));

  // Grid lines go down first so they sit under the notes instead of cutting through them.
  paintGridLines(ctx, content);
  ctx.fillStyle = appearance.content;

  for (const note of notes) {
    const projection = getVisibleMidiNoteProjection({
      noteBeat: note.beat || 0,
      noteLength: note.length || 0,
      midiOffsetBeats: Math.max(0, clip.midiOffsetBeats ?? 0),
      secondsPerBeat: 60 / Math.max(1, bpm || DEFAULT_BPM),
      windowStartSec: slice.startSec,
      windowEndSec: slice.startSec + windowDurationSec,
    });

    if (!projection) continue;
    const left = xAt(projection.startSec);
    ctx.fillRect(left, NOTES_PAD_Y + Math.floor(noteTopPx(note.pitch)) - CLIP_TITLE_HEADER_H, Math.max(1, xAt(projection.endSec) - left), noteHeightPx);
  }
};

const paintAudio = (ctx: CanvasRenderingContext2D, content: ClipContent) => {
  const { slice, appearance, waveformPath } = content;
  const { drawCols, audioStartPx, audioEndPx } = content.waveformLayout;

  if (drawCols <= 0) {
    // Waveform not ready: keep the clip colour and draw only the centre line.
    ctx.fillStyle = appearance.grid;
    ctx.fillRect(0, Math.floor(CLIP_HEIGHT_PX / 2) - CLIP_TITLE_HEADER_H, slice.widthPx, 1);

    return;
  }

  // Pads and grid go down before the waveform so the waveform reads on top of them.
  ctx.fillStyle = appearance.pad;

  if (audioStartPx > 0) ctx.fillRect(0, 0, Math.min(slice.widthPx, audioStartPx), CLIP_CONTENT_HEIGHT_PX);

  if (audioEndPx < slice.widthPx) ctx.fillRect(Math.max(0, audioEndPx), 0, slice.widthPx - Math.max(0, audioEndPx), CLIP_CONTENT_HEIGHT_PX);
  paintGridLines(ctx, content);

  if (!waveformPath) {
    ctx.strokeStyle = appearance.grid;

    for (let x = audioStartPx; x < audioEndPx; x += 6) {
      ctx.beginPath();
      ctx.moveTo(x, CLIP_HEIGHT_PX - CLIP_TITLE_HEADER_H);
      ctx.lineTo(Math.min(audioEndPx, x + 6), -CLIP_TITLE_HEADER_H);
      ctx.stroke();
    }

    return;
  }

  ctx.fillStyle = appearance.content;
  ctx.translate(-content.sliceLeftPx, 0);
  ctx.fill(waveformPath);
  ctx.translate(content.sliceLeftPx, 0);
};

// The outline of one block of the clip's waveform, from the clip's start.
export const waveformOutline = (input: {
  segment: ClipWaveformSegment;
  duration: number;
  fades: ClipFades | undefined;
  scaleY: number;
}) => {
  const { segment } = input;
  const path = new Path2D();

  const recorder: WaveformPainterContext = {
    fillStyle: "",
    beginPath: () => {},
    fill: () => {},
    moveTo: (x, y) => path.moveTo(x, y),
    lineTo: (x, y) => path.lineTo(x, y),
    arc: (...arc) => path.arc(...arc),
  };

  const fades = normalizeClipFades(input.fades, input.duration);
  const hasFade = fades.fadeInStartSec > 0 || fades.fadeInSec > 0 || fades.fadeOutSec > 0 || fades.fadeOutEndSec > 0;
  const secPerFrame = (segment.canvasEndSec - segment.canvasStartSec) / Math.max(1, segment.sourceEndFrame - segment.sourceStartFrame);

  drawWaveformSignal(recorder, {
    data: segment.data,
    sourceStartFrame: segment.sourceStartFrame,
    sourceEndFrame: segment.sourceEndFrame,
    startPx: segment.startPx,
    endPx: segment.endPx,
    topY: AUDIO_WAVEFORM_PADDING_Y,
    contentH: CLIP_HEIGHT_PX - CLIP_TITLE_HEADER_H - 2 * AUDIO_WAVEFORM_PADDING_Y,
    channelCount: Math.max(1, segment.data.channels.length),
    style: resolveWaveformPaintStyle({ color: "", backingScaleY: input.scaleY, pointRadius: segment.pointRadius }),
    fadeScaleAtSourceFrame: hasFade
      ? (frame) => normalizedFadeGainAtClipTime(fades, input.duration, segment.canvasStartSec + (frame - segment.sourceStartFrame) * secPerFrame)
      : undefined,
  });

  return path;
};

// The clip's waveform or notes, with the origin at the content's top left corner.
export const paintClipContent = (ctx: CanvasRenderingContext2D, content: ClipContent) => {
  const notes = content.clip.midi?.notes;

  if (notes && notes.length > 0) paintNotes(ctx, content, notes);
  else paintAudio(ctx, content);
};
