# How the timeline scrolls and draws clips

Goal: no missed frame at 120 Hz on a 30-track project while scrolling sideways or dragging clips.

## The parts

| Part | File | What it does |
| --- | --- | --- |
| Runway | `src/hooks/useTimelineViewport.ts`, `src/lib/timeline-viewport-geometry.ts` | The scroll area is as wide as the project, so the browser scrolls it without our code. Wider than 200,000 px, it covers a part of the project and its origin moves when the view comes within 20,000 px of its end. |
| Drawn window (`view.drawn`) | same | The view plus a margin. The canvas, the grid and the overlays are drawn for it. It moves in steps, so most scroll events draw nothing. |
| Mounted window (`view.mounted`) | same | The clips that have an element. It moves half a step apart from the drawn window, so mounting and drawing fall in different frames. |
| Clip canvas | `src/components/timeline/clip-canvas.ts`, `ClipCanvasLayer.tsx`, `clip-content-painter.ts` | One canvas for all lanes and one for the return tracks. It holds waveforms, notes, bar lines and silence. |
| Clip element | `src/components/timeline/ClipComponent.tsx` | Body, name, handles, fades, media status, focus, and the name a screen reader says. |
| Lane clips | `src/components/timeline/lane-clips.ts`, `timeline-workspace.tsx` | Which elements a lane has. A dragged clip stays in the lane it came from until the drop, so its element and focus stay. |

Paint order on the lanes: clip body 19 (20 while dragged), canvas 21, handles and fades 22, name editor 24, loop region and playhead 25.

## Rules that keep it fast

- A scroll event may only change `visibleRange`. Read `drawn` or `mounted` for anything that is drawn or mounted.
- A clip's waveform outline does not depend on where the clip is (`src/lib/clip-at-origin.ts`) or on the scroll position. Moving a clip must not build it again.
- A lane gets its clips as one list from one memo. Two sources leave it without the dragged clip for a moment, and the element is made again.
- The canvas is drawn once per update, in the same frame as the elements. An animation frame would draw it one frame late during a zoom.
- Rows out of sight get no compositor layers.

## Tests

- `clip-drag-and-scroll.browser.test.ts`: drag to another lane, copy drag, several clips, edits by another user during a drag, reload after a drop and its undo, keyboard navigation, focus, accessible names, theme change.
- `vertical-scroll-waveforms`, `follow-page-turns`, `waveform-retained-budget`, `clip-appearance`, `clip-body-selection`: what is painted, when, and what is kept.
