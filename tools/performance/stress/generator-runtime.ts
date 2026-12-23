// Runs in the browser page. Builds one stress project through the app's own local project paths, exports it as a .dawproject and uploads it.
// Written in phase 1 and never run: every call below follows a signature read in the app's source, none has been executed.
// The generator throws instead of skipping: a device left out, a sampled instrument without a sample or a playing track without a source stops the run.
import { createLocalProject, deleteLocalProject } from "../../../src/lib/local-project-db"
import { createLocalAsset } from "../../../src/lib/local-assets"
import { createLocalTimelineRepository } from "../../../src/lib/timeline-repository/local-timeline-repository"
import { createAudioEffectInstanceId, setLocalEffect, setLocalEffectInstance } from "../../../src/lib/local-effects"
import { setLocalAutomationEnvelope } from "../../../src/lib/local-automation"
import { exportDawProjectArchiveStreamed, importDawProjectArchiveStreamed } from "../../../src/lib/project-archive"
import { normalizeClipFades } from "@daw-browser/timeline-core/clip-fades"
import { AUDIO_EFFECT_CONTRACTS, INSTRUMENT_CONTRACTS, automationEnvelopeFor, createDefaultArpeggiatorParams, drumRackFor, sampleReference, zoneFor } from "./runtime-shared"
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

type Repository = ReturnType<typeof createLocalTimelineRepository>

type StoredAsset = { readonly id: string; readonly asset: PlannedAsset }

const writeAsset = async (directory: FileSystemDirectoryHandle, asset: PlannedAsset) => {
  const handle = await directory.getFileHandle(asset.name, { create: true })
  const writable = await handle.createWritable?.()

  if (!writable) throw new Error("Writable file streams are not supported.")

  try {
    for (const page of wavPieces(asset)) await writable.write(page)
    await writable.close()

    return await handle.getFile()
  } catch (error) {
    await writable.abort().catch(() => undefined)
    throw error
  }
}

const stored = (assets: ReadonlyMap<string, StoredAsset>, key: string) => {
  const entry = assets.get(key)

  if (!entry) throw new Error(`Asset ${key} was not created.`)

  return entry
}

const pitchesOf = (track: PlannedTrack) => track.clips.flatMap((clip) => clip.kind === "midi" ? clip.notes.map((note) => note.pitch) : [])

const instrumentParams = (track: PlannedTrack, assets: ReadonlyMap<string, StoredAsset>) => {
  const instrument = track.instrument

  if (!instrument) throw new Error(`${track.name}: no instrument.`)

  const samples = instrument.sampleKeys.map((key) => {
    const entry = stored(assets, key)

    return { asset: entry.asset, assetId: entry.id }
  })

  const first = samples[0]

  switch (instrument.kind) {
    case "synth": return INSTRUMENT_CONTRACTS.synth.createDefaultParams()
    case "drum-rack": return drumRackFor(pitchesOf(track), samples)
    case "sampler": {
      if (!first) throw new Error(`${track.name}: a Sampler has no sample.`)

      return { ...INSTRUMENT_CONTRACTS.sampler.createDefaultParams(), zones: [zoneFor(first.asset, first.assetId)] }
    }

    case "granular": {
      if (!first) throw new Error(`${track.name}: a Granular has no sample.`)

      return { ...INSTRUMENT_CONTRACTS.granular.createDefaultParams(), zone: zoneFor(first.asset, first.assetId) }
    }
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

    const assets = new Map<string, StoredAsset>()

    for (const asset of plan.assets) {
      stage(`asset-${asset.key}`)
      const file = await writeAsset(directory, asset)

      try {
        const row = await createLocalAsset({ projectId: project.id, file, metadata: { sourceKind: "recording", durationSec: asset.durationSec, sampleRate: asset.sampleRate, channelCount: asset.channelCount } })
        assets.set(asset.key, { id: row.id, asset })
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
          sends: track.sends.map((send) => {
            const targetId = trackIds.get(send.returnKey)

            if (!targetId) throw new Error(`${track.name}: send target ${send.returnKey} does not exist yet.`)

            return { targetId, amount: send.amount }
          }),
        })

      if (!created) throw new Error(`Could not create track ${track.key}.`)
      trackIds.set(track.key, created.id)
      await populateTrack(project.id, repository, track, created.id, assets)
    }

    stage("master")

    for (const [position, kind] of plan.masterEffects.entries()) {
      await setLocalEffectInstance(project.id, "master", `master-${kind}`, AUDIO_EFFECT_CONTRACTS[kind].createDefaultParams(), { instanceId: createAudioEffectInstanceId(), index: position })
    }

    stage("export")
    const archiveName = `${directoryName}.dawproject`
    const archiveHandle = await directory.getFileHandle(archiveName, { create: true })
    const writable = await archiveHandle.createWritable?.()

    if (!writable) throw new Error("Writable file streams are not supported.")

    try {
      await exportDawProjectArchiveStreamed(project.id, (chunk) => writable.write(chunk.slice()))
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
    const expectedTracks = plan.tracks.length

    if (restored.tracks.length !== expectedTracks || restored.clips.length !== expected.audioClips + expected.midiClips) {
      throw new Error(`Re-import differs: ${restored.tracks.length} of ${expectedTracks} tracks, ${restored.clips.length} of ${expected.audioClips + expected.midiClips} clips.`)
    }

    await deleteLocalProject(restoredId)
    restoredId = undefined
    stage("upload")
    const response = await fetch(uploadUrl, { method: "POST", headers: { "content-type": "application/vnd.dawproject" }, body: archive })

    if (!response.ok) throw new Error(`Stream upload failed: HTTP ${response.status}.`)
    Object.defineProperty(globalThis, "__stressResult", { configurable: true, value: { spec: spec.id, bytes: archive.size, counts: expected } })
  } finally {
    if (restoredId) await deleteLocalProject(restoredId).catch(() => undefined)
    await deleteLocalProject(project.id).catch(() => undefined)
    await scratch.removeEntry(directoryName, { recursive: true }).catch(() => undefined)
  }
}

const populateTrack = async (projectId: string, repository: Repository, track: PlannedTrack, trackId: string, assets: ReadonlyMap<string, StoredAsset>) => {
  if (track.instrument) {
    await setLocalEffect(projectId, trackId, "instrument", { kind: track.instrument.kind, instanceId: `instrument:${track.key}`, params: instrumentParams(track, assets) })
  }

  if (track.arpeggiator) await setLocalEffect(projectId, trackId, "arp", { ...createDefaultArpeggiatorParams(), pattern: track.arpeggiator.pattern, rate: track.arpeggiator.rate })

  const instanceIds: string[] = []

  for (const [position, kind] of track.effects.entries()) {
    const instanceId = createAudioEffectInstanceId()
    instanceIds.push(instanceId)
    await setLocalEffectInstance(projectId, trackId, kind, AUDIO_EFFECT_CONTRACTS[kind].createDefaultParams(), { instanceId, index: position })
  }

  for (const clip of track.clips) await createClip(repository, trackId, clip, assets)

  for (const lane of track.lanes) {
    const instanceId = lane.device === null ? undefined : instanceIds[lane.device]

    if (lane.device !== null && !instanceId) throw new Error(`${track.name}: automation lane ${lane.parameterId} names device ${lane.device}, which the track does not have.`)
    await setLocalAutomationEnvelope(projectId, automationEnvelopeFor(projectId, trackId, instanceId, lane, track.volume))
  }
}

const createClip = async (repository: Repository, trackId: string, clip: PlannedClip, assets: ReadonlyMap<string, StoredAsset>) => {
  if (clip.kind === "midi") {
    await repository.createClip({ trackId, name: clip.name, startSec: clip.startSec, duration: clip.durationSec, midi: { wave: clip.wave, notes: clip.notes.map((note) => ({ beat: note.beat, length: note.length, pitch: note.pitch, velocity: note.velocity })) } })

    return
  }

  const source = stored(assets, clip.assetKey)
  const reference = sampleReference(source.asset, source.id)

  await repository.createClip({
    trackId, name: clip.name, startSec: clip.startSec, duration: clip.durationSec, bufferOffsetSec: clip.bufferOffsetSec, gain: clip.gain,
    sourceAssetId: source.id, sourceAssetKey: reference.assetKey, sourceKind: reference.sourceKind, sourceDurationSec: reference.source.durationSec,
    sourceSampleRate: reference.source.sampleRate, sourceChannelCount: reference.source.channelCount,
    fades: clip.fades ? normalizeClipFades(clip.fades, clip.durationSec) : undefined,
    audioWarp: clip.warp ? { enabled: true, sourceBpm: clip.warp.sourceBpm, mode: clip.warp.mode } : undefined,
  })
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters
void run().catch((error: unknown) => {
  Object.defineProperty(globalThis, "__stressResult", { configurable: true, value: { error: error instanceof Error ? error.message : String(error) } })
})
