import { createSignal } from "solid-js";
import type { TransportControlsProps } from "~/hooks/transport-types";

const [metronomeOn, setMetronomeOn] = createSignal(false);

export const calls: string[] = [];
export const record = (name: string) => () => { calls.push(name); };

export const toolbar: TransportControlsProps = {
  playback: {
    isPlaying: false,
    playheadSec: () => 0,
    onLocate: record("transport:locate"),
    onPlay: record("transport:play"),
    onPause: record("transport:pause"),
    onStop: record("transport:stop"),
    onStopDoubleClick: record("transport:stop-double-click"),
  },
  locators: {
    atPlayhead: undefined,
    canEdit: true,
    onSet: record("locators:set"),
    onDelete: record("locators:delete"),
    onPrevious: record("locators:previous"),
    onNext: record("locators:next"),
  },
  onAddAudio: record("transport:add-audio"),
  tracksMenu: {
    syncMix: false,
    onToggleSyncMix: record("tracks:sync-mix"),
    onAddTrack: record("tracks:add"),
    onAddReturnTrack: record("tracks:add-return"),
    onAddGroupTrack: record("tracks:add-group"),
    onAddInstrumentTrack: record("tracks:add-instrument"),
  },
  midiMapMode: { onToggle: record("midi-map-mode:toggle") },
  timeline: {
    bpm: 120,
    onChangeBpm: () => {}, tempoCommitsOnRelease: false,
    timeSignature: { numerator: 4, denominator: 4 },
    timeSignatureEditable: true,
    onChangeTimeSignature: () => {},
    get metronomeEnabled() { return metronomeOn(); },
    onToggleMetronome: () => { calls.push("view:metronome"); setMetronomeOn((on) => !on); },
    gridEnabled: false,
    onToggleGrid: record("view:grid"),
    followEnabled: true,
    onToggleFollow: record("view:follow"),
    mixerVisible: false,
    onToggleMixer: record("view:mixer"),
    zoom: {
      onIn: record("view:zoom-in"),
      onOut: record("view:zoom-out"),
      onFit: record("view:zoom-fit"),
    },
    gridDenominator: 16,
    onChangeGridDenominator: (denominator) => { calls.push(`view:grid-resolution:${denominator}`); },
    loopEnabled: false,
    onToggleLoop: record("view:loop"),
  },
  recording: {
    isRecording: false,
    onToggleRecord: record("transport:record"),
  },
  edit: {
    onUndo: record("edit:undo"),
    onRedo: record("edit:redo"),
    canUndo: true,
    canRedo: true,
    canDuplicateSelection: true,
    canSplitSelection: true,
    canDeleteSelection: true,
    canCutSelection: true,
    canCopySelection: true,
    canPasteSelection: true,
    canSelectAllClips: true,
    onDeleteSelection: record("edit:delete"),
    onRename: record("edit:rename"),
    onDuplicateSelection: record("edit:duplicate"),
    onSplitSelection: record("edit:split"),
    consolidate: { enabled: true, reason: undefined, run: record("edit:consolidate") },
    createFade: { enabled: true, reason: undefined, run: record("edit:create-fade") },
    onCutSelection: record("edit:cut"),
    onCopySelection: record("edit:copy"),
    onPasteSelection: record("edit:paste"),
    onSelectAllClips: record("edit:select-all"),
    time: { enabled: true, canPaste: true, run: record("edit:time") },
    freeze: { label: "Freeze Track", reason: undefined, run: record("edit:freeze"), flatten: { label: "Flatten Track", reason: undefined, run: record("edit:flatten") }, bounce: { label: "Bounce Track in Place", reason: undefined, run: record("edit:bounce") } },
  },
  automation: {
    overrideCount: 0,
    onReEnable: record("automation:enable"),
  },
  projectMenu: {
    currentProjectId: "fixture-project",
    canManageSharing: false,
    viewOnly: false,
    projects: [],
    onOpenProject: record("project:open"),
    onCreateProject: record("project:create"),
    onDeleteProject: record("project:delete"),
    onRenameProject: record("project:rename"),
    onDuplicateProject: async () => {
      calls.push("project:duplicate");

      return { status: "error" };
    },
    onOpenExport: record("project:export"),
    onOpenDashboard: record("project:dashboard"),
    onSignIn: record("project:sign-in"),
    onLogout: record("project:logout"),
    onAbout: record("project:about"),
    onExportArchive: record("project:export-archive"),
    onImportArchive: record("project:import-archive"),
  },
  browser: {
    open: false,
    onOpen: record("view:browser-open"),
    onToggle: record("view:browser-toggle"),
    onSelectTab: (tab) => { calls.push(`view:browser-tab:${tab}`); },
  },
  midiKeyboard: {
    enabled: () => false,
    canPlay: () => false,
    targetLabel: () => null,
    octave: () => 4,
    toggle: record("midi-keyboard:toggle"),
  },
};
