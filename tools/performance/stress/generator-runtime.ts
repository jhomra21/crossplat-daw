// Runs in the browser page. Builds one stress project through the app's own local project paths, exports it as a .dawproject and uploads it.
// Written in phase 1 and never run: every call below follows a signature read in src/lib, but none has been executed.
import { createLocalProject, deleteLocalProject } from "../../../src/lib/local-project-db"
import { createLocalAsset } from "../../../src/lib/local-assets"
import { createLocalTimelineRepository } from "../../../src/lib/timeline-repository/local-timeline-repository"
import { createAudioEffectInstanceId, setLocalEffect, setLocalEffectInstance } from "../../../src/lib/local-effects"
import { setLocalAutomationEnvelope } from "../../../src/lib/local-automation"
import { exportDawProjectArchiveStreamed, importDawProjectArchiveStreamed } from "../../../src/lib/project-archive"
import {
  INSTRUMENT_CONTRACTS, automationEnvelopeFor, createDefaultAutoFilterParams, createDefaultCompressorParams, createDefaultDelayParams, createDefaultEqParams,
  createDefaultGateParams, createDefaultLimiterParams, createDefaultReverbParams, createDefaultSaturatorParams, createDefaultUtilityParams,
  type AudioEffectKind,
} from "./runtime-shared"
import { wavPieces } from "./audio"
import { assertPlanCoverage, planCounts, planProject, type PlannedAsset, type PlannedClip, type PlannedTrack } from "./plan"
import { findSpec } from "./spec"

const query = new URLSearchParams(location.search)
const uploadUrl = query.get("upload")
const specId = query.get("spec")
const trimDb = Number(query.get("trimDb") ?? "0")

if (!uploadUrl || !specId) throw new Error("Stress generator needs ?spec= and ?upload=.")

const stage = (value: string) => {
  Object.defineProperty(globalThis, "__stressStage", { configurable: true, value })
}

// Kinds that have an exported default-parameter factory in packages/shared. The rest are reported as gaps instead of being given invented parameters.
const effectDefaults: Partial<Record<AudioEffectKind, () => object>> = {
  utility: createDefaultUtilityParams, eq: createDefaultEqParams, compressor: createDefaultCompressorParams, saturator: createDefaultSaturatorParams,
  delay: createDefaultDelayParams, reverb: createDefaultReverbParams, limiter: createDefaultLimiterParams, gate: createDefaultGateParams, autofilter: createDefaultAutoFilterParams,
}

const gaps = new Set<string>()

const writeAsset = async (directory: FileSystemDirectoryHandle, asset: PlannedAsset) => {
  const handle = await directory.getFileHandle(asset.name, { create: true })
  const writable = await handle.createWritable()

  try {
    for (const page of wavPieces(asset)) await writable.write(page)
    await writable.close()

    return await handle.getFile()
  } catch (error) {
    await writable.abort().catch(() => undefined)
    throw error
  }
}

const run = async () => {
  const spec = findSpec(specId)
  const plan = planProject(spec, { trimDb })
  assertPlanCoverage(plan)
  stage("create-project")
  const project = await createLocalProject(spec.title)
  const scratch = await navigator.storage.getDirectory()
  const directoryName = `stress-${crypto.randomUUID()}`
  const directory = await scratch.getDirectoryHandle(directoryName, { create: true })
  let restoredId: string | undefined

  try {
    const repository = createLocalTimelineRepository(project.id)
    const seeded = (await repository.loadSnapshot()).tracks[0]

    if (!seeded) throw new Error("Stress project has no seeded track.")

    const assetIds = new Map<string, { id: string; asset: PlannedAsset }>()

    for (const asset of plan.assets) {
      stage(`asset-${asset.key}`)
      const file = await writeAsset(directory, asset)

      try {
        const row = await createLocalAsset({ projectId: project.id, file, metadata: { sourceKind: "recording", durationSec: asset.durationSec, sampleRate: asset.sampleRate, channelCount: asset.channelCount } })
        assetIds.set(asset.key, { id: row.id, asset })
      } finally {
        await directory.removeEntry(asset.name)
      }
    }

    // Groups and returns are created before the tracks that point at them.
    const order = [...plan.tracks.filter((track) => track.role !== "track"), ...plan.tracks.filter((track) => track.role === "track")]
    const trackIds = new Map<string, string>()

    for (const track of order) {
      stage(`track-${track.key}`)
      const index = plan.tracks.indexOf(track)
      const created = trackIds.size === 0
        ? await repository.updateTrack({ trackId: seeded.id, name: track.name, index, volume: track.volume, pan: track.pan })
        : await repository.createTrack({
          index, name: track.name, kind: track.trackKind, channelRole: track.role, volume: track.volume, pan: track.pan,
          groupId: track.groupKey ? trackIds.get(track.groupKey) : undefined,
          sends: track.sends.flatMap((send) => { const target = trackIds.get(send.returnKey); return target ? [{ targetId: target, amount: send.amount }] : [] }),
        })

      if (!created) throw new Error(`Could not create track ${track.key}.`)
      trackIds.set(track.key, created.id)
      await populateTrack(project.id, repository, track, created.id, assetIds)
    }

    // Master chain: the local effect row for the master bus is not addressed through a track id, so it is reported rather than guessed.
    if (plan.masterEffects.length > 0) gaps.add("master chain not written: master effect target id not verified")

    stage("export")
    const archiveName = `${directoryName}.dawproject`
    const archiveHandle = await directory.getFileHandle(archiveName, { create: true })
    const writable = await archiveHandle.createWritable()

    try {
      await exportDawProjectArchiveStreamed(project.id, (chunk) => writable.write(chunk))
      await writable.close()
    } catch (error) {
      await writable.abort().catch(() => undefined)
      throw error
    }

    const archive = await archiveHandle.getFile()
    stage("verify-import")
    restoredId = await importDawProjectArchiveStreamed(new File([archive], archiveName, { type: "application/vnd.dawproject" }))
    const restored = await createLocalTimelineRepository(restoredId).loadSnapshot()
    const expected = planCounts(plan)

    if (restored.tracks.length !== plan.tracks.length || restored.clips.length !== expected.audioClips + expected.midiClips) {
      throw new Error(`Re-import differs: ${restored.tracks.length} tracks, ${restored.clips.length} clips.`)
    }

    await deleteLocalProject(restoredId)
    restoredId = undefined
    stage("upload")
    const response = await fetch(uploadUrl, { method: "POST", headers: { "content-type": "application/vnd.dawproject" }, body: archive })

    if (!response.ok) throw new Error(`Stream upload failed: HTTP ${response.status}.`)
    Object.defineProperty(globalThis, "__stressResult", { configurable: true, value: { spec: spec.id, bytes: archive.size, counts: expected, gaps: [...gaps] } })
  } finally {
    if (restoredId) await deleteLocalProject(restoredId).catch(() => undefined)
    await deleteLocalProject(project.id).catch(() => undefined)
    await scratch.removeEntry(directoryName, { recursive: true }).catch(() => undefined)
  }
}

type Repository = ReturnType<typeof createLocalTimelineRepository>

const populateTrack = async (
  projectId: string,
  repository: Repository,
  track: PlannedTrack,
  trackId: string,
  assetIds: ReadonlyMap<string, { id: string; asset: PlannedAsset }>,
) => {
  if (track.instrument) {
    const contract = INSTRUMENT_CONTRACTS[track.instrument.kind]
    // Sampler, Drum Rack and Granular keep their default parameters here, so they have no sample assigned and stay silent until the sample wiring is added.
    if (track.instrument.kind !== "synth") gaps.add("sample instruments carry default params: sample assignment not wired")
    await setLocalEffect(projectId, trackId, "instrument", { kind: track.instrument.kind, instanceId: `instrument:${track.key}`, params: contract.createDefaultParams() })
  }

  const instanceIds: string[] = []

  for (const [position, kind] of track.effects.entries()) {
    const defaults = effectDefaults[kind]

    if (!defaults) { gaps.add(`effect ${kind}: no verified default-parameter factory`); instanceIds.push(""); continue }
    const instanceId = createAudioEffectInstanceId()
    instanceIds.push(instanceId)
    await setLocalEffectInstance(projectId, trackId, kind, defaults(), { instanceId, index: position })
  }

  for (const clip of track.clips) await createClip(repository, trackId, clip, assetIds)

  for (const lane of track.lanes) {
    const instanceId = lane.device === null ? undefined : instanceIds[lane.device]

    if (lane.device !== null && !instanceId) continue
    await setLocalAutomationEnvelope(projectId, automationEnvelopeFor(projectId, trackId, instanceId, lane, lane.mode === "volume-factor" ? track.volume : 1))
  }
}

const createClip = async (repository: Repository, trackId: string, clip: PlannedClip, assetIds: ReadonlyMap<string, { id: string; asset: PlannedAsset }>) => {
  if (clip.kind === "midi") {
    await repository.createClip({ trackId, name: clip.name, startSec: clip.startSec, duration: clip.durationSec, midi: { wave: clip.wave, notes: clip.notes.map((note) => ({ beat: note.beat, length: note.length, pitch: note.pitch, velocity: note.velocity })) } })

    return
  }

  const source = assetIds.get(clip.assetKey)

  if (!source) throw new Error(`Clip ${clip.name} names unknown asset ${clip.assetKey}.`)
  await repository.createClip({
    trackId, name: clip.name, startSec: clip.startSec, duration: clip.durationSec, bufferOffsetSec: clip.bufferOffsetSec, gain: clip.gain,
    sourceAssetId: source.id, sourceAssetKey: source.id, sourceKind: "recording", sourceDurationSec: source.asset.durationSec,
    sourceSampleRate: source.asset.sampleRate, sourceChannelCount: source.asset.channelCount,
    ...(clip.fades ? { fades: clip.fades } : {}),
    ...(clip.warp ? { audioWarp: clip.warp } : {}),
  })
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters
void run().catch((error: unknown) => {
  Object.defineProperty(globalThis, "__stressResult", { configurable: true, value: { error: error instanceof Error ? error.message : String(error) } })
})
