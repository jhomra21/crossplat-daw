import { For, Loading, Match, Show, Switch, lazy } from "solid-js";
import { Dialog, DialogContent } from "~/components/ui/dialog";
import type { DashboardTimelineModel } from "./types";
import type { DashboardView } from "~/lib/dashboard-view";
import { DashboardSidebarItem } from "./dashboard-sidebar";
import { DashboardProjectsView } from "./projects-view";
import { desktopBridge } from "~/lib/runtime";

// The projects list is the first screen; every other view loads when it is opened.
const DashboardGeneralView = lazy(() => import("./general-view"), { export: "DashboardGeneralView" });
const DashboardAccountView = lazy(() => import("./account-view"), { export: "DashboardAccountView" });
const DashboardFilesView = lazy(() => import("./files-view"), { export: "DashboardFilesView" });
const DashboardSamplesView = lazy(() => import("./samples-view"), { export: "DashboardSamplesView" });
const DashboardTimelineView = lazy(() => import("./timeline-view"), { export: "DashboardTimelineView" });
const DashboardKeyboardView = lazy(() => import("./keyboard-view"), { export: "DashboardKeyboardView" });
const DashboardExportView = lazy(() => import("./export-view"), { export: "DashboardExportView" });
const DashboardAudioView = lazy(() => import("./audio-view"), { export: "DashboardAudioView" });
const DashboardPluginsView = lazy(() => import("./plugins-view"), { export: "DashboardPluginsView" });

const items: readonly { view: DashboardView; label: string }[] = [
  { view: "general", label: "General" },
  { view: "audio", label: "Audio" },
  { view: "projects", label: "Projects" },
  { view: "files", label: "Local Files" },
  { view: "samples", label: "Samples" },
  { view: "timeline", label: "Timeline / DAW" },
  { view: "keyboard", label: "Keyboard Shortcuts" },
  { view: "export", label: "Export" },
];

type DashboardProps = {
  view: DashboardView | null;
  setView: (view: DashboardView | null) => void;
  canClose?: boolean;
  model?: DashboardTimelineModel;
  onOpenProject?: (projectId: string) => void;
};

export const preloadDashboardViews = () => Promise.all([DashboardGeneralView.preload(), DashboardAccountView.preload(), DashboardFilesView.preload(), DashboardSamplesView.preload(), DashboardTimelineView.preload(), DashboardKeyboardView.preload(), DashboardExportView.preload(), DashboardAudioView.preload(), DashboardPluginsView.preload()]);

export function Dashboard(props: DashboardProps) {
  const selectedView = () => props.view;
  const desktopPluginCatalog = () => desktopBridge()?.pluginCatalog;
  const canClose = () => props.canClose !== false;

  const close = () => {
    if (canClose()) props.setView(null);
  };

  return (
    <Show when={props.view}>
      <Dialog
        open
        preventScroll={false}
        onOpenChange={(open) => { if (!open) close(); }}
      >
        <DialogContent
          showCloseButton={false}
          onEscapeKeyDown={() => close()}
          class="h-[min(90vh,42rem)] w-[min(94vw,64rem)] max-w-none overflow-hidden border-border bg-background p-0 text-foreground"
        >
          <div class="flex h-full min-h-0">
            <aside class="flex w-60 shrink-0 flex-col gap-1 border-r border-sidebar-border bg-sidebar p-3">
              <div class="px-3 py-2">
                <div class="text-sm font-semibold text-sidebar-foreground">DAW Dashboard</div>
                <div class="text-xs text-muted-foreground">Workspace management</div>
              </div>
              <nav class="flex flex-1 flex-col gap-1">
                <For each={items}>
                  {(item) => (
                    <DashboardSidebarItem
                      view={item.view}
                      label={item.label}
                      active={selectedView() === item.view}
                      onSelect={props.setView}
                    />
                  )}
                </For>
                <Show when={desktopPluginCatalog()}>
                  <DashboardSidebarItem
                    view="plugins"
                    label="Plug-ins"
                    active={selectedView() === "plugins"}
                    onSelect={props.setView}
                  />
                </Show>
              </nav>
              <DashboardSidebarItem
                view="account"
                label="Account"
                active={selectedView() === "account"}
                onSelect={props.setView}
              />
            </aside>
            <section class="flex min-w-0 flex-1 flex-col">
              <Loading fallback={null}>
              <Switch>
                <Match when={selectedView() === "general"}>
                  <DashboardGeneralView />
                </Match>
                <Match when={selectedView() === "account"}>
                  <DashboardAccountView />
                </Match>
                <Match when={selectedView() === "audio"}>
                  <DashboardAudioView />
                </Match>
                <Match when={selectedView() === "projects"}>
                  <DashboardProjectsView model={props.model} onOpenProject={props.onOpenProject} />
                </Match>
                <Match when={selectedView() === "files"}>
                  <DashboardFilesView model={props.model} />
                </Match>
                <Match when={selectedView() === "samples"}>
                  <DashboardSamplesView model={props.model} />
                </Match>
                <Match when={selectedView() === "timeline"}>
                  <DashboardTimelineView model={props.model} />
                </Match>
                <Match when={selectedView() === "keyboard"}>
                  <DashboardKeyboardView />
                </Match>
                <Match when={selectedView() === "export"}>
                  <DashboardExportView model={props.model} />
                </Match>
                <Match when={selectedView() === "plugins" && desktopPluginCatalog()}>
                  <DashboardPluginsView />
                </Match>
              </Switch>
              </Loading>
            </section>
          </div>
        </DialogContent>
      </Dialog>
    </Show>
  );
}
