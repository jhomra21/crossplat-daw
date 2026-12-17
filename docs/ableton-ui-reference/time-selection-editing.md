# Time-selection editing in Ableton Live 12 (Arrangement View)

Question: when a time selection covers only part of a clip, which part does each editing command act on?

Sources are the Live 12 manual pages, fetched 2026-12-17. "Not stated" means the manual and Ableton's help center do not say. No third-party source was used for any claim here, so the "not stated" rows need a check in Live itself before we build to them.

Manual pages (anchors are the section ids on the page):

- Arrangement View: https://www.ableton.com/en/live-manual/12/arrangement-view/
- Keyboard shortcuts: https://www.ableton.com/en/live-manual/12/live-keyboard-shortcuts/
- Automation: https://www.ableton.com/en/live-manual/12/automation/

## What the manual says

### The rule that covers everything

[Selecting Clips and Time](https://www.ableton.com/en/live-manual/12/arrangement-view/#selecting-clips-and-time):

> Apart from moving and resizing clips, Arrangement editing is selection-based: you select something and then execute a command (e.g., Cut, Copy, Paste, Duplicate) on the selection.

[Using the ...Time Commands](https://www.ableton.com/en/live-manual/12/arrangement-view/#using-the-time-commands):

> Whereas the standard commands like Cut, Copy and Paste only affect the current selection, their "... Time" counterparts act upon all tracks by inserting and deleting time.

So Cut, Copy, Paste (and by the same wording Duplicate and Delete) act on the selection only. The "... Time" commands are the ones that close or open gaps, on every track.

How a time selection is made ([same section](https://www.ableton.com/en/live-manual/12/arrangement-view/#selecting-clips-and-time)):

> Clicking and dragging selects a timespan.
>
> To access the time within a clip for editing, unfold its track by clicking the button next to the track name. [...] Clicking and dragging in the clip's waveform or MIDI display allows you to select time within the clip.

The shortcut list also has "Select Time Within Clip: Shift+Alt drag in clip title bar" ([Arrangement View shortcuts](https://www.ableton.com/en/live-manual/12/live-keyboard-shortcuts/#arrangement-view)). Without a modifier, dragging a clip's title bar moves the clip ([Moving and Resizing Clips](https://www.ableton.com/en/live-manual/12/arrangement-view/#moving-and-resizing-clips): "Note that only the clip bar is draggable, it is not possible to drag from the clip's waveform or MIDI display").

### Per command

| | Command (shortcut) | Ableton behavior | Citation |
| --- | --- | --- | --- |
| a1 | Delete / Backspace on a partial selection | Acts on the selection only (see the rule above). Whether the clip is cut at the selection edges and a gap is left is **not stated** for clips. The manual states it only for automation: "the Cut, Copy, Duplicate, or Delete commands will only apply to the part of the envelope within that selection; the clip itself and other parts of the envelope will be unaffected". | [Using Edit Menu Commands](https://www.ableton.com/en/live-manual/12/automation/#using-edit-menu-commands) |
| a2 | Delete Time (Cmd+Shift+Delete) | Removes the time on **all tracks** and closes the gap. "Delete Time deletes a selection of time from the Arrangement, thereby moving any audio or MIDI clips on either side of the deleted area closer together in the timeline. This command reduces the length of your Arrangement by the amount of time you have deleted." The image below shows a clip with a selection, then the same clip with the selected part gone and the two sides joined. | [Using the ...Time Commands](https://www.ableton.com/en/live-manual/12/arrangement-view/#using-the-time-commands) (Cut Time image) |
| b | Duplicate (Cmd+D) | Listed as an editing command that acts on the selection. Where the copy lands, and whether the selection moves onto the copy, is **not stated** for the Arrangement. Only the time version is described: "Duplicate Time places a copy of the selected timespan into the Arrangement, thereby increasing its overall duration by the length of the selection." | [Selecting Clips and Time](https://www.ableton.com/en/live-manual/12/arrangement-view/#selecting-clips-and-time), [Time Commands](https://www.ableton.com/en/live-manual/12/arrangement-view/#using-the-time-commands), [shortcuts: Duplicate Cmd+D](https://www.ableton.com/en/live-manual/12/live-keyboard-shortcuts/#editing) |
| c | Dragging a partial selection | **Not stated.** The manual only says dragging a clip moves it ("Dragging a clip moves it to another song position or track") and that "You can nudge a selection of material using the left and right arrow keys". For automation, "If the line segment you are dragging is a part of time selection, Live will insert breakpoints at the selection's edges and move them with the segment" (image below). | [Moving and Resizing Clips](https://www.ableton.com/en/live-manual/12/arrangement-view/#moving-and-resizing-clips), [Selecting Clips and Time](https://www.ableton.com/en/live-manual/12/arrangement-view/#selecting-clips-and-time), [automation segments](https://www.ableton.com/en/live-manual/12/automation/) |
| d1 | Copy / Cut / Paste (Cmd+C / X / V) | "Only affect the current selection" (quote above), so a partial selection copies and cuts only the selected part. Where Paste lands is **not stated**. The same holds in the MIDI Note Editor: "The standard clipboard commands like Cut, Copy and Paste only affect the currently selected notes (or the notes within a time selection)." | [Time Commands](https://www.ableton.com/en/live-manual/12/arrangement-view/#using-the-time-commands), [MIDI clipboard](https://www.ableton.com/en/live-manual/12/editing-midi/) (11.7.2) |
| d2 | Cut Time / Copy Time / Paste Time (Cmd+Shift+X / C / V) | Act on all tracks and change the Arrangement length. "Cut Time cuts a selection of time from the Arrangement, thereby moving any audio or MIDI clips on either side of the cut area closer together in the timeline." "Paste Time places copied time into the Arrangement, thereby increasing its overall duration by the length of time you have copied." | [Time Commands](https://www.ableton.com/en/live-manual/12/arrangement-view/#using-the-time-commands), [shortcuts](https://www.ableton.com/en/live-manual/12/live-keyboard-shortcuts/#arrangement-view) |
| e | Split (Cmd+E) | With a time selection, the selected part becomes its own clip. "You can also isolate a specific portion within a clip by dragging over the desired area of the clip's waveform or MIDI display and then using the same shortcut or context menu option to separate out that selection into a new clip." With only a click: "divide the clip at that location. The newly split clip will have its own clip edges and can be moved or edited like any other clip." The shortcut list also has "Split Arrangement Clip Based on Time Selection: Cmd+Shift+E". | [Splitting Clips](https://www.ableton.com/en/live-manual/12/arrangement-view/#splitting-clips), [shortcuts: Editing](https://www.ableton.com/en/live-manual/12/live-keyboard-shortcuts/#editing) |
| f | Consolidate (Cmd+J) | "The Consolidate command combines selected material from several adjacent clips into one new clip. The command can be applied to clips per track or to adjacent clips across multiple tracks." For audio, "a new sample is created for every track in the selection", recorded from the warp engine output before the track's effects and mixer. What it does with a partly selected clip is **not stated**. The manual image shows two clips with a gap between them becoming one clip with silence in the middle. | [Consolidating Clips](https://www.ableton.com/en/live-manual/12/arrangement-view/#consolidating-clips) |
| g | Selections over several tracks / empty space | A selection can span tracks ("Holding Shift while clicking extends an existing selection in the same track or across tracks"). Cut, Copy, Paste, Duplicate, Delete act on the selection; the "... Time" commands act on all tracks. Consolidate works "across multiple tracks" and bounces create "a separate audio track for every track on which a clip is selected". Behavior of empty space inside a selection for Delete and Duplicate is **not stated** (Duplicate Time copies the whole timespan, "increasing its overall duration by the length of the selection"). | [Selecting Clips and Time](https://www.ableton.com/en/live-manual/12/arrangement-view/#selecting-clips-and-time), [Time Commands](https://www.ableton.com/en/live-manual/12/arrangement-view/#using-the-time-commands), [Consolidating](https://www.ableton.com/en/live-manual/12/arrangement-view/#consolidating-clips) |
| h1 | Fades at the new clip edges | The manual does not say what happens to fades when a command makes new edges. It says "fades are a property of clips rather than the tracks that contain them, and are independent of automation envelopes". It does say that with **Create Fades on Clip Edges** on (Record, Warp & Launch Settings), "adjacent audio clips will automatically get 4 ms crossfades" and a default 4 ms fade protects "clip edges". Whether that setting applies to edges created by Split or Delete is **not stated**. | [Audio Clip Fades and Crossfades](https://www.ableton.com/en/live-manual/12/arrangement-view/#audio-clip-fades-and-crossfades) |
| h2 | Automation in the selection | Automation moves with clips by default: "When you move Arrangement View clips, Live moves automation data with the clip. Sometimes, you might want to lock the envelopes to the timeline position rather associate them with the clips. You can achieve this by enabling the Lock Envelopes toggle". Edit commands on a selection in an automation lane touch only that envelope range. A selection spanning several lanes applies to "all envelopes within the selection". Whether a Duplicate of a partial clip also duplicates the automation under it is **not stated** for clip selections. | [Locking Envelopes](https://www.ableton.com/en/live-manual/12/automation/#locking-envelopes-in-automation-lanes), [Using Edit Menu Commands](https://www.ableton.com/en/live-manual/12/automation/#using-edit-menu-commands) |

Other statements about time selections that may matter:

- [Zoom](https://www.ableton.com/en/live-manual/12/arrangement-view/#navigation-and-zooming): "If you select time on a clip in the Arrangement, the editor in the Clip View will zoom in on that selected time as well."
- [Frozen tracks](https://www.ableton.com/en/live-manual/12/computer-audio-resources-and-strategies/): "If the dragged clip is partially selected in the Arrangement, the new frozen track will contain only the selected portion of the clip." This is the one place the manual says a drag of a partly selected clip carries only the selected part (here, dragging a frozen clip to the drop area).
- [Crop](https://www.ableton.com/en/live-manual/12/clip-view/#cropping-clips): "Crop Clip Sample to Time Selection ... appears in the context menu whenever you make a time selection in the clip" (Cmd+Shift+J).
- [Bounce](https://www.ableton.com/en/live-manual/12/bounce-to-audio/): "Bounce to New Track commits individual clips or a time selection to new audio clips on a separate track and mutes the source clips or selection."
- Reverse: "select the range of time you want to reverse, and choose the Reverse Clip(s) command [...] or press the R shortcut key", for audio only.
- Arrow keys: "Move Clips with Arrow Keys ... lets you use the left and right arrow keys to move selected clips and/or the time selection" ([shortcuts](https://www.ableton.com/en/live-manual/12/live-keyboard-shortcuts/)).

Ableton's help center (help.ableton.com) was searched with its article-search API for these topics and returned no article that covers time-selection editing. The Live 10 and 11 manuals use the same wording for "Selecting Clips and Time" and Duplicate Time; the other sections were not compared.

## Images

All from the Live 12 manual (see `README.md` for the index).

- `split.png`: a time selection (pale cyan) inside one clip, then the result: three clips, the middle one selected. This is the manual's picture for Split with a selection.
- `cut-time-result.png`: left, a selection inside a clip; right, after Cut Time the two sides of the clip join and the clip is shorter.
- `consolidate-result.png`: top, two clips with a gap; bottom, one consolidated clip with the gap kept as silence.
- `adjusting-track-height.png`: the unfolded, taller track that you need before you can select time inside a clip.
- `automation-segment-time-selection-edges.png`: left, a time selection over a clip and its automation; right, after dragging the segment, breakpoints stay at the selection edges.
- `lock-envelopes-toggle.png`: the Lock Envelopes toggle (the padlock button).
- `create-fades-on-clip-edges.png`: the setting row for Create Fades on Clip Edges.

## Crossplat today

Read from the code on `origin/master` after the Cut change. Evidence is file:line; the range clipboard, paste, duplicate and range-delete code lives in `src/hooks/create-timeline-range-edit.ts`, which `src/hooks/useTimelineClipActions.ts` spreads into its handlers.

How a time range is made: a marquee drag from empty lane space calls `selectTimeRange` (`src/hooks/useTimelineSelection.ts:299-369`, snapped to the grid). Shift+click extends it (`useTimelineSelection.ts:160-192`). A press and drag on a clip body also selects time, and only the clip's title bar moves the clip (PR #223, covered by `src/components/timeline/clip-body-selection.browser.test.ts`), so a range can start inside a clip.

Keys are routed in `src/hooks/useTimelineKeyboard.ts` (duplicate :231, split :242, consolidate :253, cut :264, copy :276, paste :283, delete :360) and wired in `src/components/Timeline.tsx:1872-1895`. All of them call `src/hooks/useTimelineClipActions.ts`.

| | Command | What we do with a partial clip in the range | Evidence |
| --- | --- | --- | --- |
| a1 | Delete / Backspace | Matches Ableton's Delete as far as the manual goes: only the selected part is removed. The clip is trimmed (selection at one end), or split in two (selection in the middle, a new clip is created for the right piece), or deleted (fully covered). The gap stays. Automation points inside the range are removed and boundary points are added. Runs for every track in the range; clips on other tracks and outside the range are untouched. No-op when nothing overlaps. | `create-timeline-range-edit.ts:271-368` (action `timeline.range.delete`), `packages/control-core/src/timeline-range-delete.ts:59-148` |
| a2 | Delete Time | Not implemented. No shortcut or menu command closes the gap. | `rg` for insert silence / delete, cut, copy, paste, duplicate time finds nothing in `src` or `packages` |
| b | Duplicate (Cmd+D) | Matches: copies only the selected part of each clip (trimmed with the same split code as Split) and pastes it right after the range, at `range.endSec`. The selection then moves onto the copy. Automation in the range is copied with it. Without a range it duplicates whole selected clips. Does not remove or trim clips already sitting where the copy lands (the paste only creates clips). | `create-timeline-range-edit.ts:250-260`, `:135-244` (selection moves at :235-243), `src/lib/timeline-section-edit.ts:46-105` |
| c | Drag a partial selection | Not implemented. Nothing moves a time range's content. Dragging in a clip body selects a new range; dragging the title bar moves the whole clip, and the range is not consulted. | `clip-body-selection.browser.test.ts` (`title-drag-moves-the-clip`, `body-drag-selects-a-time-range`) |
| d1 | Copy (Cmd+C) | Copies only the selected part of each clip plus the automation in the range. With no range, copies the selected clips. | `create-timeline-range-edit.ts:124-133`, `:84-93` |
| d1 | Paste (Cmd+V) | Pastes the fragments at the start of the range, or at the playhead with no range; the selection moves onto the pasted block. Like Duplicate, it does not clear what is underneath. | `create-timeline-range-edit.ts:262-269`, `:135-244` |
| d1 | Cut (Cmd+X) | Matches: with a range, copies the selected part and the automation in it, then runs the same `timeline.range.delete` as Delete, so the gap stays and one undo restores it. The clipboard is written only after the delete went through, so a refused cut (a frozen track) leaves the previous clipboard. With no range, copies and deletes the selected clips. With only a track selected it does nothing (it never reaches track delete). On desktop macOS the Edit menu's Cut owns Cmd+X and the keyboard handler stands down, so the range is cut once. | `create-timeline-range-edit.ts:394-420`, `useTimelineKeyboard.ts:264-274`, `src/hooks/user-commands.ts:78-80`, `apps/desktop/application-menu.ts` (`cut` command) |
| d2 | Cut/Copy/Paste Time | Not implemented. | same `rg`, no matches |
| e | Split (Cmd+E) | Matches: with a range, cuts at both edges on the range's tracks so the selected part becomes its own clip; with no range, cuts at the insert marker. Ableton's separate Cmd+Shift+E "Split Arrangement Clip Based on Time Selection" is not bound (Cmd+Shift+E opens Export here). | `src/lib/timeline-split.ts:24-29`, `:31-48`; `useTimelineKeyboard.ts:240-249`, `:322`; `src/components/dashboard/shortcut-registry.ts:31` |
| f | Consolidate (Cmd+J) | MIDI only. With a range, merges what lies inside the range on the range's tracks into one clip and keeps the parts outside the range as separate clips (so partial clips are handled). Audio clips are refused. | `src/lib/timeline-consolidate.ts:30-96`, `:56` (`consolidateRefusals.audio`) |
| g | Several tracks, empty space | A range holds a list of tracks and every command above runs on all of them. Tracks the range does not list are untouched. Empty space inside the range: Delete skips it, Duplicate and Copy keep the offsets, so gaps are preserved. | `src/lib/timeline-range-selection.ts:9-12`, `timeline-section-edit.ts:78-105` |
| h1 | Fades at new edges | The cut edges get zero-length fades on the inner side (`clipFadesForFragment`). The original outer fade stays on the outer edge. There is no Create Fades on Clip Edges setting or 4 ms declick fade. | `packages/timeline-core/src/split-clip.ts:63-94`, `packages/timeline-core/src/clip-fades.ts:212-228`; no matches for the setting in `src` or `packages` |
| h2 | Automation | In Delete, Copy and Duplicate the track automation inside the range is included (clamped to the range with boundary points). There is no Lock Envelopes toggle; Split does not touch automation. Device (effect) automation is skipped: only `track` targets are copied. | `timeline-section-edit.ts:111-136`, `timeline-range-delete.ts:114-145`, `create-timeline-range-edit.ts:73-82` |

## Gaps

The owner's request (delete, duplicate, move on a selection covering part of a clip should act on that part) is already met for Delete, Duplicate, Copy, Cut, Paste and Split. These are what is left, most important first:

1. **Move** a time selection's content is missing. Dragging inside a range selects a new range; dragging a clip's title bar moves the whole clip. Ableton does not say how it works (manual: not stated), so the exact behavior needs a check in Live before building it.
2. **Paste and Duplicate do not clear the destination.** If the copy lands on existing clips, the clips overlap. Whether Live overwrites is not stated in the manual; check in Live.
3. **Delete Time, Cut Time, Copy Time, Paste Time, Duplicate Time, Insert Silence** are missing (Ableton shortcuts Cmd+Shift+Delete, X, C, V, D and Cmd+I).
4. **Audio Consolidate** is refused; Ableton consolidates audio too (new sample per track).
5. **Create Fades on Clip Edges** (4 ms declick on clip edges and crossfades between adjacent clips) does not exist.
6. **Lock Envelopes** does not exist. Automation always follows a range.
7. **Shift+Alt drag in a clip's title bar** (Ableton's "Select Time Within Clip") does not select time here; the title bar always moves the clip. Dragging in the clip body already selects time.
8. Shortcut gap: Cmd+Shift+E is Export here and "Split Based on Time Selection" in Ableton.
9. Device-effect automation inside a range is not copied or trimmed.

Open question for the owner: if the request was filed because partial-clip editing felt broken, the cause is likely gap 1 (a drag inside a range does not move its content), not Delete or Duplicate.
