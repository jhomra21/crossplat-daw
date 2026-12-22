// Disk and memory estimates per project, and the refusal to start a size when the disk would drop under the floor.
import { statfs } from "node:fs/promises"
import { wavBytes } from "./audio"
import type { ProjectPlan } from "./plan"

export const minimumFreeDiskBytes = 15 * 1024 ** 3

// The Mac this runs on has 18 GB of RAM; the guard in the run plan refuses a size whose estimate exceeds this share of it.
export const memoryShareLimit = 0.5

export type ProjectBudget = {
  readonly wavBytes: number
  readonly archiveBytes: number
  // OPFS copy inside the browser profile, plus the archive, plus the scratch file the generator writes while exporting.
  readonly peakDiskBytes: number
  // Decoded float32 audio if every asset were decoded at once: the upper bound, not what the app keeps.
  readonly decodedAudioBytes: number
}

export const estimateBudget = (plan: ProjectPlan): ProjectBudget => {
  const wav = plan.assets.reduce((sum, asset) => sum + wavBytes(asset), 0)
  const decoded = plan.assets.reduce((sum, asset) => sum + Math.round(asset.sampleRate * asset.durationSec) * asset.channelCount * 4, 0)
  // The archive stores the WAV bytes as they are; metadata is small next to them.
  const archive = wav + 4 * 1024 * 1024

  return { wavBytes: wav, archiveBytes: archive, peakDiskBytes: wav + archive * 2, decodedAudioBytes: decoded }
}

export const freeDiskBytes = async (path: string) => {
  const stats = await statfs(path)

  return stats.bavail * stats.bsize
}

export const assertDiskRoom = async (path: string, budget: ProjectBudget) => {
  const free = await freeDiskBytes(path)

  if (free - budget.peakDiskBytes < minimumFreeDiskBytes) {
    throw new Error(`Refusing to start: ${(free / 1024 ** 3).toFixed(1)} GiB free, this size needs up to ${(budget.peakDiskBytes / 1024 ** 3).toFixed(2)} GiB and the floor is 15 GiB.`)
  }
}
