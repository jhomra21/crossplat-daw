import { createEffect, type Component } from "solid-js";
import { createClipCanvas, type ClipCanvasRect } from "./clip-canvas";

export const createClipCanvasLayer = (options: {
  window: () => ClipCanvasRect;
  devicePixelRatio: () => number;
  // Changes when the browser may have lost or rescaled what was drawn.
  redrawVersion: () => number;
}) => {
  const canvas = createClipCanvas(options);

  createEffect(
    () => {
      void options.window();
      void options.devicePixelRatio();
      void options.redrawVersion();
    },
    () => canvas.redraw(),
  );

  const Layer: Component = () => <canvas ref={(element) => canvas.bind(element)} data-clip-canvas aria-hidden="true" class="pointer-events-none absolute z-21" />;

  return { canvas, Layer };
};
