export type SpectrumFrame = {
  data: Float32Array
  sampleRate: number
  graphRevision?: number
  transportEpoch?: number
  sequence?: bigint
  nodeId?: bigint
  fftSize?: number
  binCount?: number
}

export type TrackStereoLevels = {
  left: number
  right: number
  // Absent from sources that only report RMS (the native host).
  clipped?: boolean
}

export type TrackStereoLevelsBatch = ReadonlyMap<string, TrackStereoLevels>

export type TrackStereoLevelsListener = (levels: TrackStereoLevelsBatch) => void

export type MasterStereoLevelsListener = (levels: TrackStereoLevels) => void
