import type { ParentComponent } from "solid-js";
import type { DrawnTimelineWindow } from "~/lib/timeline-viewport-geometry";

// A box at the drawn window's place on the runway, for content that is laid out from the window's start instead of the runway's.
export const DrawnWindow: ParentComponent<{ window: DrawnTimelineWindow; interactive?: boolean }> = (props) => (
  <div
    class={["absolute inset-y-0", { "pointer-events-none": !props.interactive }]}
    style={{ left: `${props.window.leftPx}px`, width: `${props.window.widthPx}px` }}
  >
    {props.children}
  </div>
);
