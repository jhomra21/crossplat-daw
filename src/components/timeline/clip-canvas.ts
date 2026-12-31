import { onCleanup } from "solid-js";

export type ClipCanvasRect = { leftPx: number; topPx: number; widthPx: number; heightPx: number };

// One clip's content on the shared canvas, in runway pixels.
export type ClipPainter = {
  // Where the content goes, or null while the clip shows none.
  rect: () => ClipCanvasRect | null;
  // Clips with a higher order are painted over those with a lower one.
  order: () => number;
  // Called with the origin at the rectangle's corner and the drawing clipped to it.
  paint: (ctx: CanvasRenderingContext2D) => void;
};

// Canvas memory grows with the window; past this many device pixels the content is drawn at a lower resolution instead.
const MAX_BACKING_PIXELS = 24_000_000;

const intersects = (a: ClipCanvasRect, b: ClipCanvasRect) => (
  a.leftPx < b.leftPx + b.widthPx && b.leftPx < a.leftPx + a.widthPx
  && a.topPx < b.topPx + b.heightPx && b.topPx < a.topPx + a.heightPx
);

const backingScale = (window: ClipCanvasRect, devicePixelRatio: number) => {
  const dpr = Math.min(3, Math.max(1, devicePixelRatio));
  const pixels = window.widthPx * window.heightPx * dpr * dpr;

  return pixels > MAX_BACKING_PIXELS ? dpr * Math.sqrt(MAX_BACKING_PIXELS / pixels) : dpr;
};

// The waveforms and notes of all clips of a surface, on one canvas that covers the drawn window. The canvas is moved and fully redrawn
// when the window moves; otherwise only the clips that changed, and those they overlap, are painted again.
export const createClipCanvas = (options: {
  window: () => ClipCanvasRect;
  devicePixelRatio: () => number;
}) => {
  const painters = new Set<ClipPainter>();
  const painted = new Map<ClipPainter, ClipCanvasRect>();
  const changed = new Set<ClipPainter>();
  let vacated: ClipCanvasRect[] = [];
  let redrawAll = true;
  let canvas: HTMLCanvasElement | undefined;
  let scheduled = false;

  const draw = () => {
    scheduled = false;
    const ctx = canvas?.getContext("2d");

    if (!canvas || !ctx) return;
    const window = options.window();
    const scale = backingScale(window, options.devicePixelRatio());
    const ordered = [...painters].sort((a, b) => a.order() - b.order());

    if (redrawAll) {
      const widthPx = Math.max(1, Math.round(window.widthPx * scale));
      const heightPx = Math.max(1, Math.round(window.heightPx * scale));

      if (canvas.width !== widthPx) canvas.width = widthPx;

      if (canvas.height !== heightPx) canvas.height = heightPx;
      canvas.style.left = `${window.leftPx}px`;
      canvas.style.top = `${window.topPx}px`;
      canvas.style.width = `${window.widthPx}px`;
      canvas.style.height = `${window.heightPx}px`;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, widthPx, heightPx);
      painted.clear();
    }

    const dirty = redrawAll ? [window] : vacated;

    if (!redrawAll) {
      for (const painter of changed) {
        const before = painted.get(painter);
        const after = painter.rect();

        if (before) dirty.push(before);

        if (after) dirty.push(after);
      }
    }

    const toWindow = () => ctx.setTransform(scale, 0, 0, scale, -window.leftPx * scale, -window.topPx * scale);
    toWindow();
    ctx.save();

    if (!redrawAll) {
      ctx.beginPath();

      for (const rect of dirty) ctx.rect(rect.leftPx, rect.topPx, rect.widthPx, rect.heightPx);
      ctx.clip();

      for (const rect of dirty) ctx.clearRect(rect.leftPx, rect.topPx, rect.widthPx, rect.heightPx);
    }

    for (const painter of ordered) {
      const rect = painter.rect();

      if (!rect || !intersects(rect, window)) {
        painted.delete(painter);
        continue;
      }

      if (!dirty.some((region) => intersects(region, rect))) continue;
      painted.set(painter, rect);
      ctx.save();
      ctx.beginPath();
      ctx.rect(rect.leftPx, rect.topPx, rect.widthPx, rect.heightPx);
      ctx.clip();
      // The clip's body lies over the clips below it, so their content must not show through.
      ctx.clearRect(rect.leftPx, rect.topPx, rect.widthPx, rect.heightPx);
      ctx.translate(rect.leftPx, rect.topPx);
      painter.paint(ctx);
      ctx.restore();
    }

    ctx.restore();
    changed.clear();
    vacated = [];
    redrawAll = false;
  };

  // Once after all effects of an update, and still in its frame: an animation frame asked for during a zoom, which runs in one itself,
  // would draw the content a frame after the clips around it.
  const schedule = () => {
    if (!canvas || scheduled) return;
    scheduled = true;
    queueMicrotask(draw);
  };

  onCleanup(() => {
    canvas = undefined;
  });

  return {
    bind: (element: HTMLCanvasElement) => {
      canvas = element;
      redrawAll = true;
      schedule();
    },
    redraw: () => {
      redrawAll = true;
      schedule();
    },
    add: (painter: ClipPainter) => {
      painters.add(painter);
      onCleanup(() => {
        const rect = painted.get(painter);
        painters.delete(painter);
        painted.delete(painter);
        changed.delete(painter);

        if (rect) vacated.push(rect);
        schedule();
      });

      return () => {
        changed.add(painter);
        schedule();
      };
    },
  };
};

export type ClipCanvas = ReturnType<typeof createClipCanvas>;
