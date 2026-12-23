import { createLocalProject, deleteLocalProject } from "../../../src/lib/local-project-db"
import { createLocalAsset } from "../../../src/lib/local-assets"
import { exportDawProjectArchive } from "../../../src/lib/project-archive"
import { createLocalTimelineRepository } from "../../../src/lib/timeline-repository/local-timeline-repository"
import { encodePlanarFloat32Wav } from "@daw-browser/audio-engine/recording-encode-wav"
import { userCaseClips, userCaseClipGain, userCaseColors, userCaseProjectName, userCaseSample, userCaseSampleRate, userCaseSourceSec, userCaseTracks } from "./spec"

const uploadUrl = new URLSearchParams(location.search).get("upload")

if (!uploadUrl) throw new Error("Fixture generator upload URL is missing.")

// The encoder takes at most 16,384 frames per block.
const blockFrames = 16_384

const createWav = async () => {
  const frames = userCaseSampleRate * userCaseSourceSec
  const samples = Float32Array.from({ length: frames }, (_, frame) => userCaseSample(frame))
  const bytes = new Uint8Array(frames * 2 * Float32Array.BYTES_PER_ELEMENT + 4096)
  let length = 0

  const sink = {
    write: async (chunk: { position: number; data: Uint8Array }) => {
      bytes.set(chunk.data, chunk.position)
      length = Math.max(length, chunk.position + chunk.data.byteLength)
    },
    close: async () => undefined,
    abort: async () => undefined,
  }

  await encodePlanarFloat32Wav({
    sampleRate: userCaseSampleRate,
    channelCount: 2,
    capturedFrames: frames,
    blocks: (async function* () {
      for (let start = 0; start < frames; start += blockFrames) {
        const block = samples.slice(start, start + blockFrames)

        yield { frameCount: block.length, channels: [block, block] }
      }
    })(),
    sink,
  })

  return new File([bytes.slice(0, length)], "user-case-source.wav", { type: "audio/wav", lastModified: 1_700_000_000_000 })
}

const run = async () => {
  const project = await createLocalProject(userCaseProjectName)

  try {
    const asset = await createLocalAsset({
      projectId: project.id,
      file: await createWav(),
      metadata: { sourceKind: "recording", durationSec: userCaseSourceSec, sampleRate: userCaseSampleRate, channelCount: 2 },
    })

    const repository = createLocalTimelineRepository(project.id)
    const seeded = (await repository.loadSnapshot()).tracks[0]

    if (!seeded) throw new Error("Generated project is missing its seeded first track.")
    await repository.updateTrack({ trackId: seeded.id, name: "Dynamics 1", volume: 1, color: userCaseColors[0], index: 0 })
    const trackIds = [seeded.id]

    for (let index = 1; index < userCaseTracks; index += 1) {
      trackIds.push((await repository.createTrack({ index, kind: "audio", name: `Dynamics ${index + 1}`, volume: 1, color: userCaseColors[index] })).id)
    }

    for (const clip of userCaseClips) {
      const trackId = trackIds[clip.trackIndex]

      if (trackId === undefined) throw new Error(`Missing track ${clip.trackIndex}.`)
      await repository.createClip({
        trackId, name: clip.name, startSec: clip.startSec, duration: userCaseSourceSec, sourceAssetId: asset.id, sourceAssetKey: asset.id, sourceKind: "recording",
        sourceDurationSec: userCaseSourceSec, sourceSampleRate: userCaseSampleRate, sourceChannelCount: 2, bufferOffsetSec: 0, gain: userCaseClipGain, color: userCaseColors[clip.trackIndex],
      })
    }

    const snapshot = await repository.loadSnapshot()

    if (snapshot.tracks.length !== userCaseTracks || snapshot.clips.length !== userCaseClips.length) throw new Error(`Expected ${userCaseTracks} tracks and ${userCaseClips.length} clips, got ${snapshot.tracks.length} and ${snapshot.clips.length}.`)
    const response = await fetch(uploadUrl, { method: "POST", headers: { "content-type": "application/vnd.dawproject" }, body: await exportDawProjectArchive(project.id) })

    if (!response.ok) throw new Error(`Fixture archive upload failed with HTTP ${response.status}.`)
    Object.defineProperty(globalThis, "__userCaseResult", { configurable: true, value: { tracks: snapshot.tracks.length, clips: snapshot.clips.length } })
  } finally {
    await deleteLocalProject(project.id).catch(() => undefined)
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters
void run().catch((error: unknown) => {
  Object.defineProperty(globalThis, "__userCaseResult", { configurable: true, value: { error: error instanceof Error ? error.message : String(error) } })
})
