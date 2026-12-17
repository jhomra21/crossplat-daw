import { Match, Show, Switch } from "solid-js"
import * as DialogPrimitive from "@kobalte/core/dialog"
import { Button } from "~/components/ui/button"
import { Dialog } from "~/components/ui/dialog"
import type { ProjectLoadState } from "~/lib/project-load-state"

// Blocks the timeline while a project is not yet ready to play. It is in the document from the first frame, but its CSS
// (project-loading-reveal) holds it invisible for a moment, so a project that opens at once never flashes it.
export function ProjectLoadingDialog(props: {
  open: boolean
  projectName: string | undefined
  state: ProjectLoadState
  onBackToProjects: () => void
  onOpenAnyway: () => void
}) {
  let backButton: HTMLButtonElement | undefined

  return (
    <Dialog open={props.open} modal>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay class="project-loading-reveal fixed inset-0 z-50 bg-background/60" />
        <div class="fixed inset-0 z-50 flex items-center justify-center">
          <DialogPrimitive.Content
            data-project-loading
            data-phase={props.state.phase}
            class="project-loading-reveal grid w-full max-w-sm gap-4 border border-border bg-app-surface p-6 text-foreground shadow-lg"
            onEscapeKeyDown={(event) => event.preventDefault()}
            onInteractOutside={(event) => event.preventDefault()}
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              backButton?.focus()
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              document.querySelector<HTMLElement>("button[aria-label='Play']")?.focus()
            }}
          >
            <DialogPrimitive.Title class="truncate text-base font-semibold leading-none">
              Loading {props.projectName ?? "project"}
            </DialogPrimitive.Title>
            <DialogPrimitive.Description class="text-sm text-muted-foreground">
              <Switch>
                <Match when={props.state.phase === "loading-audio"}>
                  Loading audio {props.state.done} of {props.state.total}
                </Match>
                <Match when={props.state.phase === "preparing-engine"}>Preparing audio engine…</Match>
                <Match when={true}>Opening project…</Match>
              </Switch>
            </DialogPrimitive.Description>
            <Show
              when={props.state.phase === "loading-audio"}
              fallback={
                <div role="progressbar" aria-label="Loading project" class="h-1.5 w-full overflow-hidden bg-border">
                  <div class="project-loading-indeterminate h-full w-2/5 bg-primary" />
                </div>
              }
            >
              <div
                role="progressbar"
                aria-label="Loading audio"
                aria-valuemin={0}
                aria-valuemax={props.state.total}
                aria-valuenow={props.state.done}
                class="h-1.5 w-full bg-border"
              >
                <div class="h-full bg-primary" style={{ width: `${(props.state.done / props.state.total) * 100}%` }} />
              </div>
            </Show>
            <div class="flex justify-end gap-2">
              <Button ref={(el) => { backButton = el }} variant="outline" onClick={() => props.onBackToProjects()}>Back to projects</Button>
              <Button variant="ghost" onClick={() => props.onOpenAnyway()}>Open anyway</Button>
            </div>
          </DialogPrimitive.Content>
        </div>
      </DialogPrimitive.Portal>
    </Dialog>
  )
}
