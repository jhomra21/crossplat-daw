import { createComponent } from "solid-js";
import { render } from "@solidjs/web";
import { Menubar } from "~/components/ui/menubar";
import { EditMenu } from "./edit-menu";
import { ViewMenu } from "./view-menu";
import { useTimelineKeyboard } from "~/hooks/useTimelineKeyboard";
import { calls, record, toolbar } from "./production-toolbar-fixture";

const arrangement = document.createElement("div");

arrangement.id = "arrangement";

arrangement.tabIndex = 0;

arrangement.style.cssText = "position: absolute; top: 320px; left: 320px; width: 200px; height: 100px";

const root = document.createElement("div");

document.body.append(arrangement, root);

document.addEventListener("keydown", (event) => {
  if (event.ctrlKey && event.key.toLowerCase() === "d") event.preventDefault();
}, { capture: true });

const dispose = render(() => {
  useTimelineKeyboard({
    enabled: () => true,
    onSpace: record("timeline:space"),
    onContinuePlayback: record("timeline:continue-playback"),
    onDelete: record("timeline:delete"),
    onDuplicate: record("timeline:duplicate"),
    onSplit: record("timeline:split"),
    onConsolidate: record("timeline:consolidate"),
    onCreateFade: record("timeline:create-fade"),
    onSelectAllClips: record("timeline:select-all"),
    onCut: () => {
      calls.push("timeline:cut");

      return true;
    },
    onCopy: () => { calls.push("timeline:copy");

 return true; },
    onPaste: () => { calls.push("timeline:paste");

 return true; },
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
    onNudgeClips: () => false,
    onNavigateClips: () => false,
    executeExtensionShortcut: () => { calls.push("timeline:extension");

 return true; },
    onUndo: record("timeline:undo"),
    onRedo: record("timeline:redo"),
  });

  return createComponent(Menubar, {
    class: "fixture-menubar",
    get children() {
      return [
        createComponent(ViewMenu, { toolbar }),
        createComponent(EditMenu, { toolbar }),
      ];
    },
  });
}, root);

const snapshot = () => {
  const trigger = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find((element) => element.textContent?.trim() === "View");

  const menu = [...document.querySelectorAll<HTMLElement>('[role="menu"]')]
    .find((element) => element.getClientRects().length > 0) ?? null;

  return {
    calls: [...calls],
    activeId: document.activeElement?.id ?? "",
    activeText: document.activeElement?.textContent?.trim() ?? "",
    activeRole: document.activeElement?.getAttribute("role") ?? "",
    activeInMenu: menu?.contains(document.activeElement) ?? false,
    viewExpanded: trigger?.getAttribute("aria-expanded") ?? null,
    menuVisible: menu !== null && trigger?.getAttribute("aria-expanded") === "true",
    menuItems: [...(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]
      .map((item) => item.textContent?.trim() ?? ""),
  };
};

Object.assign(window, {
  productionMenuFocus: {
    calls,
    snapshot,
    dispose,
  },
});
