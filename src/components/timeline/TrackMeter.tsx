import { createEffect, type Component } from "solid-js";
import ClipIndicator from "./ClipIndicator";
import type { MeterWatch } from "./create-track-sidebar-meters";

type TrackMeterProps = {
  label: string;
  lit: boolean;
  onReset: () => void;
  watch: MeterWatch;
};

const CLIPPING_LEVEL = 0.98;

// Paints a bar's level as a scale of its full-height fill, writing only when the level moves by a device pixel of the well and
// toggling the clipping colour only as it crosses the threshold, so a held tone costs the DOM nothing.
const barPainter = (well: HTMLElement, bar: HTMLElement) => {
  let wellPx = 0;
  let level = 0;
  let paintedPx = 0;
  let clipping = false;

  const paint = (next: number) => {
    level = next;

    const px = Math.round(level * wellPx * devicePixelRatio);

    if (px !== paintedPx) {
      paintedPx = px;
      bar.style.transform = `scaleY(${level})`;
    }

    if (level >= CLIPPING_LEVEL !== clipping) {
      clipping = !clipping;
      bar.classList.toggle("bg-meter-clipping", clipping);
      bar.classList.toggle("bg-meter-safe", !clipping);
    }
  };

  // The well's height sets the pixel grain; a bar that was first shown before the well was measured is painted again once it is.
  const observer = new ResizeObserver(() => {
    wellPx = well.clientHeight;
    paint(level);
  });

  observer.observe(well);

  return { paint, stop: () => observer.disconnect() };
};

// Ableton's stereo meter at the right edge of a header: it spans the row's full height, with the clip LED on top.
const TrackMeter: Component<TrackMeterProps> = (props) => {
  let leftWell: HTMLDivElement | undefined;
  let leftBar: HTMLDivElement | undefined;
  let rightWell: HTMLDivElement | undefined;
  let rightBar: HTMLDivElement | undefined;

  createEffect(
    () => props.watch,
    (watch) => {

      if (!leftWell || !leftBar || !rightWell || !rightBar) return;

      const left = barPainter(leftWell, leftBar);
      const right = barPainter(rightWell, rightBar);

      const stopWatching = watch((levels) => {
        left.paint(levels.left);
        right.paint(levels.right);
      });

      return () => {
        stopWatching();
        left.stop();
        right.stop();
      };
    },
  );

  return (
    <div class="track-meter-strip relative my-1.5 ml-2 mr-1.5 shrink-0 self-stretch">
      <ClipIndicator label={props.label} lit={props.lit} onReset={props.onReset} />
      <div class="absolute inset-x-0 bottom-0 top-1.5 flex items-end justify-center gap-1" aria-hidden="true">
        <div ref={(element) => { leftWell = element; }} class="relative h-full w-1 overflow-hidden bg-meter-well">
          <div ref={(element) => { leftBar = element; }} class="absolute inset-0 origin-bottom bg-meter-safe" style={{ transform: "scaleY(0)" }} />
        </div>
        <div ref={(element) => { rightWell = element; }} class="relative h-full w-1 overflow-hidden bg-meter-well">
          <div ref={(element) => { rightBar = element; }} class="absolute inset-0 origin-bottom bg-meter-safe" style={{ transform: "scaleY(0)" }} />
        </div>
      </div>
    </div>
  );
};

export default TrackMeter;
