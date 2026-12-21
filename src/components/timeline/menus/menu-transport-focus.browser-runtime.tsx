import { createComponent } from "solid-js";
import { render } from "@solidjs/web";
import TransportControls from "../TransportControls";
import { useTimelineKeyboard } from "~/hooks/useTimelineKeyboard";
import { calls, record, toolbar } from "./production-toolbar-fixture";

const arrangement = document.createElement("div");

arrangement.id = "arrangement";

arrangement.tabIndex = 0;

arrangement.setAttribute("data-timeline-clip", "1");

arrangement.style.cssText = "position: absolute; top: 320px; left: 320px; width: 200px; height: 100px";

const root = document.createElement("div");

document.body.append(root, arrangement);

const dispose = render(() => {
  useTimelineKeyboard({
    enabled: () => true,
    onSpace: record("timeline:space"),
    onContinuePlayback: record("timeline:continue-playback"),
    onDelete: record("timeline:delete"),
    onDuplicate: record("timeline:duplicate"),
    onSplit: record("timeline:split"),
    onConsolidate: record("timeline:consolidate"),
    onSelectAllClips: record("timeline:select-all"),
    onCut: () => {
      calls.push("timeline:cut");

      return true;
    },
    onCopy: () => {
      calls.push("timeline:copy");

      return true;
    },
    onPaste: () => {
      calls.push("timeline:paste");

      return true;
    },
    onAddAudioTrack: record("timeline:add-audio-track"),
    onAddReturnTrack: record("timeline:add-return-track"),
    onAddGroupTrack: record("timeline:add-group-track"),
    onGroupSelectedTracks: record("timeline:group-selected"),
    onUngroupSelectedTrack: record("timeline:ungroup-selected"),
    onAddInstrumentTrack: record("timeline:add-instrument-track"),
    onOpenExport: record("timeline:export"),
    onFreezeTrack: record("timeline:freeze"),
    onToggleFollow: record("timeline:follow"),
    onToggleLoop: record("timeline:loop"),
    onLocateStart: record("timeline:locate-start"),
    onLocateEnd: record("timeline:locate-end"),
    onNudgeClips: (direction) => {
      calls.push(`timeline:nudge:${direction}`);

      return true;
    },
    onNavigateClips: () => false,
    executeExtensionShortcut: () => true,
    onUndo: record("timeline:undo"),
    onRedo: record("timeline:redo"),
  });

  return createComponent(TransportControls, toolbar);
}, root);

const state = () => ({
  calls: [...calls],
  active: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent?.trim() ?? document.activeElement?.tagName ?? "",
  activeTag: document.activeElement?.tagName ?? "",
  menuOpen: document.querySelector('[role="menu"]') !== null,
  metronome: (() => {
    const button = document.querySelector('[aria-label="Metronome"]');

    return {
      pressed: button?.getAttribute("aria-pressed") ?? null,
      className: button?.className ?? "",
    };
  })(),
  viewMetronomeItem: (() => {
    const item = [...document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]')].find((element) => element.textContent?.includes("Metronome") && element.closest('[role="menu"]'));

    return item ? { role: item.getAttribute("role"), checked: item.getAttribute("aria-checked"), hasCheck: item.querySelector("svg") !== null } : null;
  })(),
});

Object.assign(window, { menuTransportFocus: { state, clear: () => { calls.length = 0; }, dispose } });
