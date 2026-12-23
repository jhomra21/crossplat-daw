// What a stress project is made of. Every number here is a decision; the plan (plan.ts) turns it into concrete content.

export const stressSeed = 20_261_221

// Tempo and meter are single project settings in this app (no tempo map): `project.settings.set` carries one tempo and one time signature.
// 120 BPM in 4/4 makes a bar exactly two seconds, which keeps every time in the plan easy to read.
export const projectTempoBpm = 120
export const secondsPerBar = 2
export const beatsPerBar = 4

// 160 bars is 320 s, over the 5 minutes asked for. Everything plays at once from bar 120 to bar 152.
export const arrangementBars = 160
export const allPlayBars = { start: 120, end: 152 } as const

export const ladderSizes = [6, 30, 60, 100, 200] as const

export type LadderSize = (typeof ladderSizes)[number]

// One value per variable, the same for every track. Only the single-variable projects use it.
export type Uniform = {
  readonly clipsPerTrack: number
  readonly clipBars: number
  readonly notesPerClip: number
  readonly devicesPerTrack: number
  // Four lanes per track (volume, pan and the first parameter of the first two devices); 0 leaves them out.
  readonly automationPointsPerLane: number
  readonly distinctAssets: number
}

export type ProjectSpec = {
  readonly id: string
  readonly title: string
  readonly seed: number
  readonly tracks: number
  readonly uniform?: Uniform
}

export const ladderSpec = (tracks: LadderSize): ProjectSpec => ({ id: `ladder-${String(tracks).padStart(3, "0")}`, title: `Stress ${tracks} tracks`, seed: stressSeed + tracks, tracks })

export const baseUniform: Uniform = { clipsPerTrack: 8, clipBars: 4, notesPerClip: 64, devicesPerTrack: 2, automationPointsPerLane: 0, distinctAssets: 4 }

export const singleVariableTracks = 30

const variableNames = ["clipsPerTrack", "notesPerClip", "devicesPerTrack", "automationPointsPerLane", "distinctAssets", "clipBars"] as const

const variableLabels = {
  clipsPerTrack: "clips-per-track",
  notesPerClip: "notes-per-clip",
  devicesPerTrack: "devices-per-track",
  automationPointsPerLane: "automation-points",
  distinctAssets: "distinct-assets",
  clipBars: "clip-length",
} as const

export type VariableName = (typeof variableNames)[number]

// Three steps each; the middle one is the base. 32 clips of 4 bars on a 160-bar arrangement is the most that fits without overlapping. Notes per clip stop at 256: a 4-bar clip holds 16 beats, so 256 notes is a 1/64 grid.
// Assets stop at 96: the audio core holds 256 assets in all and reserves 128 slots for Drum Rack pads (portable-wasm-protocol.ts:33), so 128 clip assets would not fit.
export const variableSteps: Readonly<Record<VariableName, readonly [number, number, number]>> = {
  clipsPerTrack: [1, 8, 32],
  notesPerClip: [8, 64, 256],
  devicesPerTrack: [0, 2, 8],
  automationPointsPerLane: [0, 100, 1000],
  distinctAssets: [2, 16, 96],
  clipBars: [1, 4, 16],
}

export const singleVariableSpecs: readonly ProjectSpec[] = variableNames.flatMap((variable) => (
  variableSteps[variable].map((value) => ({
    id: `var-${variableLabels[variable]}-${value}`,
    title: `Stress ${variableLabels[variable]} ${value}`,
    seed: stressSeed,
    tracks: singleVariableTracks,
    uniform: { ...baseUniform, [variable]: value },
  }))
))

// The graph holds 64 nodes: every track, group and return, plus the master (native/audio-core/src/audio_core_internal.h:78). The plan adds
// floor(tracks / 16) groups and 3 returns from 30 tracks up, so 57 tracks make 57 + 3 + 3 = 63 channels and 64 nodes (the most that fits),
// and 58 tracks make 65 nodes (the first that does not). limits.ts predicts this from the plan; the first run confirms it.
export const boundaryTracks = { fit: 57, over: 58 } as const

export const boundarySpecs: readonly ProjectSpec[] = [
  { id: "boundary-fit-057", title: "Stress boundary 57 tracks (fits)", seed: stressSeed + boundaryTracks.fit, tracks: boundaryTracks.fit },
  { id: "boundary-over-058", title: "Stress boundary 58 tracks (over)", seed: stressSeed + boundaryTracks.over, tracks: boundaryTracks.over },
]

export const allSpecs: readonly ProjectSpec[] = [...ladderSizes.map(ladderSpec), ...boundarySpecs, ...singleVariableSpecs]

export const findSpec = (id: string) => {
  const spec = allSpecs.find((candidate) => candidate.id === id)

  if (!spec) throw new Error(`Unknown stress project "${id}". Known: ${allSpecs.map((candidate) => candidate.id).join(", ")}`)

  return spec
}
