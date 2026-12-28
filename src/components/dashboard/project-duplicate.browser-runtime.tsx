import { createComponent } from "solid-js";
import { render, type JSX } from "@solidjs/web";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { createDefaultUtilityParams, automationTargetKey, type AutomationEnvelope } from "@daw-browser/shared";
import { externalProcessorSchema } from "@daw-browser/external-plugins";
import { sha256 } from "@noble/hashes/sha2.js";
import { DashboardProjectsView } from "./projects-view";
import { Menubar } from "~/components/ui/menubar";
import { FileMenu } from "~/components/timeline/menus/file-menu";
import { calls, toolbar } from "~/components/timeline/menus/production-toolbar-fixture";
import { createLocalAsset, readLocalAssetBytes } from "~/lib/local-assets";
import { setLocalAutomationEnvelope } from "~/lib/local-automation";
import { setLocalEffectInstance } from "~/lib/local-effects";
import { appendLocalExternalProcessor, persistLocalExternalProcessorState } from "~/lib/external-plugins";
import {
  createLocalProject,
  deleteLocalProject,
  exportLocalProjectRows,
  listLocalProjects,
  openLocalProjectDb,
  setLocalProjectTimeSignature,
} from "~/lib/local-project-db";
import { createLocalTimelineRepository } from "~/lib/timeline-repository/local-timeline-repository";
import { readLocalTrackFreezeFingerprints } from "~/lib/freeze/local-track-freeze-fingerprints";
import { setLocalTrackFreeze } from "~/lib/freeze/local-track-freeze-store";
import { makeFreeze } from "~/lib/freeze/freeze-test-fixtures";
import { duplicateLocalProject } from "~/lib/project-copy";

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

queryClient.setQueryData(["session"], null);

const hex = (bytes: Uint8Array) => Array.from(sha256(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

// A mono 16-bit WAV of a sine, so the bytes decode and each asset has distinct content.
const wav = (seconds: number, hertz: number) => {
  const rate = 8000;
  const samples = Math.round(seconds * rate);
  const buffer = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(buffer);
  const text = (offset: number, value: string) => [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));

  text(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples * 2, true);

  for (let index = 0; index < samples; index += 1) {
    view.setInt16(44 + index * 2, Math.round(Math.sin((2 * Math.PI * hertz * index) / rate) * 12000), true);
  }

  return new File([buffer], "tone-" + hertz + ".wav", { type: "audio/wav" });
};

const processor = (instanceId: string, targetId: string) => externalProcessorSchema.parse({
  instanceId,
  targetId,
  index: 0,
  manifest: {
    identity: { format: "vst3", classId: "class-1", vendor: "Vendor", name: "Fixture", version: "1", architecture: "arm64", discoveredPath: "/local/Fixture.vst3", binaryFingerprint: "a".repeat(64) },
    role: "effect",
    audioInputs: [{ name: "Input", channels: 2, enabled: true }],
    audioOutputs: [{ name: "Output", channels: 2, enabled: true }],
    sidechainInputs: [],
    parameters: [{ id: 1, title: "Gain", unit: "", minimum: 0, maximum: 1, defaultValue: 0.5, stepCount: 100, readOnly: false, hidden: false }],
    latencyFrames: 0,
    tailFrames: 0,
    supportsBypass: true,
    supportsEditor: true,
    supportsState: true,
  },
  parameterOverrides: { "1": 0.875 },
  latencyFrames: 0,
  tailFrames: 0,
  bypassed: false,
  health: { state: "ready", updatedAt: 1 },
  launchReference: { version: 1, classId: "class-1", vendorId: "Vendor", architecture: "arm64", bundleFingerprint: "c".repeat(64), binaryFingerprint: "a".repeat(64), scannerCatalogVersion: 2 },
  updatedAt: 1,
});

const envelope = (projectId: string, trackId: string): AutomationEnvelope => {
  const target = { kind: "track" as const, trackId };

  return {
    id: "env-" + trackId,
    projectId,
    target,
    targetKey: automationTargetKey(target, "volume"),
    parameterId: "volume",
    enabled: true,
    points: [{ id: "p1", timeSec: 1, value: 0.4, interpolation: "linear" }, { id: "p2", timeSec: 3, value: 0.9, interpolation: "linear" }],
    updatedAt: 5,
  };
};

const seed = async () => {
  const project = await createLocalProject("Duplicate source");
  const id = project.id;
  const repository = createLocalTimelineRepository(id);
  const group = await repository.createTrack({ name: "Group", kind: "audio", channelRole: "group", color: "#aa3333" });
  const returnTrack = await repository.createTrack({ name: "Return A", kind: "audio", channelRole: "return", color: "#3333aa" });

  const drums = await repository.createTrack({
    name: "Drums", kind: "audio", groupId: group.id, outputTargetId: group.id, color: "#33aa33", volume: 0.6, pan: -0.25,
    sends: [{ targetId: returnTrack.id, amount: 0.35, tap: "post-fader" }],
  });

  const keys = await repository.createTrack({ name: "Keys", kind: "instrument" });
  const tone = await createLocalAsset({ projectId: id, file: wav(2, 440), metadata: { durationSec: 2, sampleRate: 8000, channelCount: 1 } });
  const bass = await createLocalAsset({ projectId: id, file: wav(1, 110), metadata: { durationSec: 1, sampleRate: 8000, channelCount: 1 } });
  const rendered = await createLocalAsset({ projectId: id, file: wav(4, 220), metadata: { sourceKind: "freeze", durationSec: 4, sampleRate: 8000, channelCount: 1 } });

  await repository.createClip({
    trackId: drums.id, name: "Tone", startSec: 1, duration: 2, sourceAssetId: tone.id, sourceAssetKey: tone.id, sourceKind: "upload",
    sourceDurationSec: 2, sourceSampleRate: 8000, sourceChannelCount: 1,
    fades: { fadeInSec: 0.25, fadeOutSec: 0.5, fadeInCurve: 0.2, fadeOutCurve: -0.3 },
  });

  await repository.createClip({
    trackId: drums.id, name: "Bass", startSec: 4, duration: 1, sourceAssetId: bass.id, sourceAssetKey: bass.id, sourceKind: "upload",
    sourceDurationSec: 1, sourceSampleRate: 8000, sourceChannelCount: 1,
  });

  const midi = { wave: "sine" as const, notes: [{ id: "n1", beat: 0, length: 1, pitch: 60, velocity: 0.8 }] };
  await repository.createClip({ trackId: keys.id, name: "Chords", startSec: 0, duration: 2, midi });
  await setLocalEffectInstance(id, drums.id, "utility", { version: 1, state: { ...createDefaultUtilityParams(), gainDb: 3 } }, { instanceId: "utility-drums" });
  await setLocalEffectInstance(id, returnTrack.id, "utility", { version: 1, state: { ...createDefaultUtilityParams(), gainDb: -6 } }, { instanceId: "utility-return" });
  await setLocalAutomationEnvelope(id, envelope(id, drums.id));

  const { index: _index, ...unindexed } = processor(crypto.randomUUID(), drums.id);
  const vst = await appendLocalExternalProcessor(id, unindexed);
  const stateBytes = new Uint8Array([9, 8, 7, 6, 5]);
  await persistLocalExternalProcessorState(id, vst.instanceId, { bytes: stateBytes, sha256: hex(stateBytes) });

  const fingerprints = await readLocalTrackFreezeFingerprints(id, { id: keys.id, name: "Keys", kind: "instrument", channelRole: "track", volume: 0.8, sends: [], clips: [] });

  await setLocalTrackFreeze(id, makeFreeze({
    trackId: keys.id,
    lockedInputsFingerprint: fingerprints.lockedInputsFingerprint,
    clipsFingerprintAtFreeze: fingerprints.clipsFingerprint,
    segments: [{ id: "seg-1", assetKey: rendered.id, startSec: 0, durationSec: 4, sampleRate: 8000, channelCount: 1 }],
    windows: [{ id: "w1", segmentId: "seg-1", contentOriginFileSec: 0, bodyEndFileSec: 2, tailEndFileSec: 3 }],
    clipWindowIds: {},
  }));

  const db = await openLocalProjectDb(id);
  await db.put("projectState", { key: "bpm", value: 97, updatedAt: 7 });
  await db.put("projectState", { key: "loop", value: { enabled: true, startSec: 1, endSec: 5 }, updatedAt: 7 });
  await db.put("projectState", { key: "projectMix", value: { masterVolume: 0.7 }, updatedAt: 7 });
  await db.put("entities", { kind: "locator", id: "loc-1", value: { id: "loc-1", name: "Verse", timeSec: 2 }, updatedAt: 7 });
  await setLocalProjectTimeSignature(id, { numerator: 3, denominator: 4 });

  return { id, drumsId: drums.id, keysId: keys.id, vstInstanceId: vst.instanceId };
};

// IndexedDB rows as JSON; binary payloads become arrays so the test process can compare them.
const jsonRows = async (projectId: string) => {
  const rows = await exportLocalProjectRows(projectId);

  return JSON.parse(JSON.stringify({
    entities: rows.entities,
    assets: rows.assets,
    projectState: rows.projectState,
    syncState: rows.syncState,
    externalPluginArtifacts: rows.externalPluginArtifacts.map((row) => ({ ...row, payload: row.payload ? Array.from(row.payload) : null })),
  }));
};

// Decodes every audio asset so a missing or truncated file fails here, and returns the decoded length with the file hash.
const playable = async (projectId: string) => {
  const context = new OfflineAudioContext(1, 8000, 8000);
  const rows = await exportLocalProjectRows(projectId);

  return Promise.all(rows.assets.map(async (asset) => {
    const result = await readLocalAssetBytes(projectId, asset.id);

    if (result.status !== "ready") return { id: asset.id, status: result.status };
    const bytes = new Uint8Array(await result.file.arrayBuffer());
    const decoded = await context.decodeAudioData(bytes.buffer.slice(0));

    return { id: asset.id, status: "ready", hash: hex(bytes), seconds: decoded.duration };
  }));
};

let dispose: (() => void) | undefined;

const mount = (view: () => JSX.Element) => {
  dispose?.();
  document.body.replaceChildren();
  dispose = render(() => createComponent(QueryClientProvider, { client: queryClient, get children() { return view(); } }), document.body);
};

Object.assign(window, {
  dup: {
    seed,
    jsonRows,
    playable,
    calls,
    mountDashboard: () => mount(() => DashboardProjectsView({ onOpenProject: () => {} })),
    mountFileMenu: (projectId: string) => mount(() => createComponent(Menubar, {
      get children() {
        return createComponent(FileMenu, {
          toolbar: {
            ...toolbar,
            projectMenu: {
              ...toolbar.projectMenu,
              currentProjectId: projectId,
              onDuplicateProject: async (id: string) => {
                const copy = await duplicateLocalProject(id);
                calls.push("project:duplicate");

                return { status: "success" as const, projectId: copy.id };
              },
            },
          },
        });
      },
    })),
    names: async () => (await listLocalProjects()).map((project) => ({ id: project.id, name: project.name })),
    // Edits the copy the way a user would: rename a track, delete a clip, change an effect, rewrite the VST state.
    editProject: async (projectId: string, trackId: string) => {
      const repository = createLocalTimelineRepository(projectId);
      const snapshot = await repository.loadSnapshot();
      await repository.updateTrack({ trackId, name: "Edited", volume: 0.1 });
      await repository.deleteClip(snapshot.clips[0]!.id);
      await setLocalEffectInstance(projectId, trackId, "utility", { version: 1, state: { ...createDefaultUtilityParams(), gainDb: -12 } }, { instanceId: "utility-drums" });
      const db = await openLocalProjectDb(projectId);
      const artifact = (await db.getAll("externalPluginArtifacts"))[0]!;
      await db.put("externalPluginArtifacts", { ...artifact, payload: new Uint8Array([1]), byteLength: 1 });
    },
    deleteProject: (projectId: string) => deleteLocalProject(projectId),
  },
});
