// Turns a ProjectSpec into concrete content: tracks, clips, notes, devices, automation and the audio assets they use.
// Pure and deterministic: the same spec and options always give the same plan. No I/O, no app code beyond the registries.
import type { AudioEffectKind, InstrumentKind } from "@daw-browser/shared"
import { recipeFor, type AssetRecipe } from "./audio"
import { arpeggiatorPatterns, arpeggiatorRates, effectKinds, firstAutomationParameter, groupChain, instrumentKinds, masterChain, returnChains, uniformDeviceCycle } from "./catalog"
import { childSeed, createRandom, type Random } from "./random"
import { allPlayBars, arrangementBars, beatsPerBar, projectTempoBpm, secondsPerBar, type ProjectSpec, type Uniform } from "./spec"

export type PlannedAsset = {
  readonly key: string
  readonly name: string
  readonly use: "clip" | "sample"
  readonly sampleRate: 44_100 | 48_000
  readonly channelCount: 1 | 2
  readonly durationSec: number
  readonly recipe: AssetRecipe
}

export type PlannedNote = { readonly beat: number; readonly length: number; readonly pitch: number; readonly velocity: number }

export type PlannedClip =
  | {
    readonly kind: "audio"
    readonly name: string
    readonly assetKey: string
    readonly startSec: number
    readonly durationSec: number
    readonly bufferOffsetSec: number
    readonly gain: number
    readonly fades?: { readonly fadeInSec: number; readonly fadeOutSec: number; readonly crossfadeBeforeSec?: number }
    readonly warp?: { readonly sourceBpm: number; readonly mode: "repitch" | "stretch" }
  }
  | { readonly kind: "midi"; readonly name: string; readonly startSec: number; readonly durationSec: number; readonly wave: "sine" | "square" | "sawtooth" | "triangle"; readonly notes: readonly PlannedNote[] }

// mode "ratio": the point is a 0..1 position in the parameter's range. "volume-factor": a multiple of the track's staged volume.
// "pan": -1..1 scaled by the point. Mixer lanes never leave the staged level behind, so automation cannot make a quiet mix loud.
export type PlannedLane = {
  readonly device: number | null
  readonly parameterId: string
  readonly mode: "ratio" | "volume-factor" | "pan"
  readonly points: readonly { readonly timeSec: number; readonly value: number; readonly interpolation: "linear" | "hold" }[]
}

export type PlannedTrack = {
  readonly key: string
  readonly name: string
  readonly trackKind: "audio" | "instrument"
  readonly role: "track" | "group" | "return"
  readonly archetype: string
  readonly groupKey: string | null
  readonly volume: number
  readonly pan: number
  readonly instrument?: { readonly kind: InstrumentKind; readonly sampleKeys: readonly string[] }
  readonly arpeggiator?: { readonly pattern: string; readonly rate: string }
  readonly effects: readonly AudioEffectKind[]
  readonly sends: readonly { readonly returnKey: string; readonly amount: number }[]
  readonly lanes: readonly PlannedLane[]
  readonly clips: readonly PlannedClip[]
}

export type ProjectPlan = {
  readonly spec: ProjectSpec
  readonly tempoBpm: number
  readonly tracks: readonly PlannedTrack[]
  readonly assets: readonly PlannedAsset[]
  readonly masterEffects: readonly AudioEffectKind[]
  readonly masterVolume: number
}

export type PlanOptions = {
  // Applied to every track volume. The first run on a size shows the master peak; this moves it, then the project is generated again.
  readonly trimDb: number
}

export const defaultPlanOptions: PlanOptions = { trimDb: 0 }

const at = <Value>(values: readonly Value[], index: number): Value => {
  const value = values[index]

  if (value === undefined) throw new Error(`Plan index ${index} is out of range (${values.length}).`)

  return value
}

const bars = (count: number) => count * secondsPerBar
const trackLabel = (index: number) => String(index + 1).padStart(3, "0")
const round = (value: number, places = 4) => Math.round(value * 10 ** places) / 10 ** places

// ---- audio assets ----

const assetPoolDurations = [96, 64, 32, 16, 8] as const

const clipAssetPool = (spec: ProjectSpec, audioTracks: number): PlannedAsset[] => {
  const random = createRandom(childSeed(spec.seed, "assets"))
  const count = spec.uniform ? spec.uniform.distinctAssets : Math.max(3, Math.min(100, Math.round(audioTracks * 0.55)))

  return Array.from({ length: count }, (_, index) => {
    // The single-variable projects keep assets identical (mono, 44.1 kHz, 40 s) so that only their number varies.
    if (spec.uniform) return { key: `clip-${index}`, name: `clip-source-${index}.wav`, use: "clip", sampleRate: 44_100, channelCount: 1, durationSec: 40, recipe: recipeFor(index, spec.seed) }

    return {
      key: `clip-${index}`,
      name: `clip-source-${index}.wav`,
      use: "clip",
      sampleRate: index % 2 === 0 ? 44_100 : 48_000,
      channelCount: index % 3 === 0 ? 1 : 2,
      durationSec: assetPoolDurations[index] ?? random.pick([8, 16, 32, 64, 96]),
      recipe: recipeFor(index, spec.seed),
    }
  })
}

const longAsset = (key: string, sampleRate: 44_100 | 48_000, channelCount: 1 | 2, durationSec: number, seed: number): PlannedAsset => ({
  key, name: `${key}.wav`, use: "clip", sampleRate, channelCount, durationSec, recipe: recipeFor(1, seed),
})

const sampleAssetCount = 12

// Short instrument samples: even indexes are drum hits, odd ones sustained tones for Sampler and Granular.
const sampleAssets = (seed: number): PlannedAsset[] => Array.from({ length: sampleAssetCount }, (_, index) => ({
  key: `sample-${index}`,
  name: `instrument-sample-${index}.wav`,
  use: "sample",
  sampleRate: index % 2 === 0 ? 44_100 : 48_000,
  channelCount: index % 4 < 2 ? 1 : 2,
  durationSec: index % 2 === 0 ? 1 : 4,
  recipe: index % 2 === 0 ? { kind: "drums", hz: 60, seed: seed + index } : { kind: "tone", hz: 130.81 * 2 ** (index / 12), seed: seed + index },
}))

// ---- audio clips ----

type AudioArchetype = "long" | "sections" | "loops" | "chops" | "warped" | "crossfade" | "single"

const audioArchetypes = ["sections", "sections", "sections", "loops", "loops", "chops", "warped", "crossfade", "single"] as const

const audioClip = (asset: PlannedAsset, startBar: number, lengthSec: number, random: Random, extra: Partial<Extract<PlannedClip, { kind: "audio" }>> = {}): PlannedClip => {
  const durationSec = round(Math.min(lengthSec, asset.durationSec))
  const room = asset.durationSec - durationSec
  const bufferOffsetSec = extra.bufferOffsetSec ?? (room > 1 && random.chance(0.5) ? round(random.range(0, room)) : 0)

  return {
    kind: "audio", name: `${asset.key} bar ${startBar + 1}`, assetKey: asset.key, startSec: round(bars(startBar)), durationSec, bufferOffsetSec, gain: 1, ...extra,
  }
}

const pickAsset = (pool: readonly PlannedAsset[], neededSec: number, random: Random) => {
  const candidates = pool.filter((asset) => asset.durationSec >= neededSec)
  const shared = candidates.slice(0, Math.min(4, candidates.length))

  return random.chance(0.3) ? random.pick(shared) : random.pick(candidates)
}

const uniformAudioClips = (uniform: Uniform, pool: readonly PlannedAsset[], trackIndex: number): PlannedClip[] => (
  Array.from({ length: uniform.clipsPerTrack }, (_, index) => {
    const asset = at(pool, (trackIndex + index) % pool.length)

    return { kind: "audio", name: `${asset.key} bar ${index * uniform.clipBars + 1}`, assetKey: asset.key, startSec: bars(index * uniform.clipBars), durationSec: bars(uniform.clipBars), bufferOffsetSec: 0, gain: 1 }
  })
)

const ladderAudioClips = (archetype: AudioArchetype, pool: readonly PlannedAsset[], longKey: string | undefined, startBar: number, random: Random): PlannedClip[] => {
  const end = allPlayBars.end
  const clips: PlannedClip[] = []

  if (archetype === "long") {
    const asset = pool.find((candidate) => candidate.key === longKey)

    if (!asset) throw new Error("Long audio asset missing from the plan.")

    return [{ kind: "audio", name: `${asset.key} bar 1`, assetKey: asset.key, startSec: 0, durationSec: bars(arrangementBars), bufferOffsetSec: 0, gain: 1 }]
  }

  if (archetype === "sections") {
    for (let cursor = startBar; cursor < end;) {
      const length = Math.min(random.pick([8, 16, 32]), end - cursor)
      const asset = pickAsset(pool, bars(length), random)
      clips.push(audioClip(asset, cursor, bars(length), random, { fades: { fadeInSec: round(random.range(0.01, 0.5)), fadeOutSec: round(random.range(0.01, 0.5)) } }))
      cursor += length

      // A gap now and then, never inside the section where everything plays.
      if (cursor < 112 && random.chance(0.2)) cursor += 4
    }
  } else if (archetype === "loops") {
    const asset = pickAsset(pool, bars(2), random)

    for (let cursor = startBar; cursor < end; cursor += 2) clips.push(audioClip(asset, cursor, bars(2), random, { bufferOffsetSec: 0 }))
  } else if (archetype === "chops") {
    for (let cursor = startBar; cursor < end; cursor += 1) {
      if (cursor < allPlayBars.start && !random.chance(0.6)) continue
      const length = random.pick([0.25, 0.5, 1])
      const asset = pickAsset(pool, bars(length), random)
      clips.push(audioClip(asset, cursor, bars(length), random))
    }
  } else if (archetype === "warped") {
    for (let cursor = startBar; cursor < end; cursor += 8) {
      const asset = pickAsset(pool, bars(Math.min(8, end - cursor)), random)
      clips.push(audioClip(asset, cursor, bars(Math.min(8, end - cursor)), random, { warp: { sourceBpm: random.pick([90, 100, 110, 128, 140]), mode: random.pick(["repitch", "stretch"] as const) } }))
    }
  } else if (archetype === "crossfade") {
    // Each clip starts half a bar before the previous one ends; the overlap is the crossfade.
    for (let cursor = startBar; cursor < end; cursor += 7.5) {
      const asset = pickAsset(pool, bars(8), random)
      const fade = bars(0.5)
      clips.push(audioClip(asset, cursor, bars(Math.min(8, end - cursor + 0.5)), random, { fades: { fadeInSec: fade, fadeOutSec: fade, crossfadeBeforeSec: fade } }))
    }
  } else {
    const asset = pickAsset(pool, bars(end - startBar), random)
    clips.push(audioClip(asset, startBar, bars(end - startBar), random, { bufferOffsetSec: 0 }))
  }

  return clips
}

// ---- MIDI clips ----

type MidiArchetype = "sparse" | "dense" | "fast" | "chords" | "long" | "arp" | "drums"

const midiArchetypes: readonly MidiArchetype[] = ["sparse", "dense", "fast", "chords", "long", "arp"]

const minor = [0, 2, 3, 5, 7, 8, 10] as const

// Clamped to the MIDI range: the random walk of the dense pattern can drift out of it.
const scalePitch = (root: number, degree: number) => Math.min(127, Math.max(0, root + at(minor, ((degree % 7) + 7) % 7) + 12 * Math.floor(degree / 7)))

const notesFor = (archetype: MidiArchetype, clipBeats: number, root: number, random: Random): PlannedNote[] => {
  const velocity = () => round(random.range(0.45, 0.8), 2)
  const notes: PlannedNote[] = []

  switch (archetype) {
    case "sparse":
      for (let beat = 0; beat < clipBeats; beat += 4) notes.push({ beat, length: 3, pitch: scalePitch(root, beat / 4 % 2 === 0 ? 0 : 4), velocity: velocity() })
      break

    case "dense": {
      let degree = 0

      for (let step = 0; step < clipBeats * 4; step += 1) {
        degree += random.int(-2, 2)
        notes.push({ beat: step / 4, length: 0.2, pitch: scalePitch(root, degree), velocity: velocity() })
      }

      break
    }

    case "fast": {
      let degree = 0

      for (let step = 0; step < clipBeats * 8; step += 1) {
        degree += step % 8 < 4 ? 1 : -1
        notes.push({ beat: step / 8, length: 0.1, pitch: scalePitch(root, degree), velocity: velocity() })
      }

      break
    }

    case "chords":
      for (let beat = 0; beat < clipBeats; beat += 2) {
        const base = random.int(0, 4)

        for (const offset of [0, 2, 4, 6]) notes.push({ beat, length: 1.8, pitch: scalePitch(root, base + offset), velocity: velocity() })
      }

      break

    case "long":
      for (const [index, offset] of [0, 2, 4].entries()) notes.push({ beat: index * 0.5, length: clipBeats - index, pitch: scalePitch(root, offset), velocity: velocity() })
      break

    case "arp":
      for (const offset of [0, 2, 4]) notes.push({ beat: 0, length: clipBeats, pitch: scalePitch(root, offset), velocity: velocity() })
      break

    case "drums":
      for (let step = 0; step < clipBeats * 2; step += 1) {
        const beat = step / 2
        notes.push({ beat, length: 0.25, pitch: 42, velocity: velocity() })

        if (step % 4 === 0) notes.push({ beat, length: 0.25, pitch: 36, velocity: 0.8 })

        if (step % 4 === 2) notes.push({ beat, length: 0.25, pitch: 38, velocity: 0.75 })

        if (step % 8 === 7) notes.push({ beat, length: 0.5, pitch: 46, velocity: 0.6 })
      }

      break
  }

  return notes
}

// Evenly spaced notes: the one variable the notes-per-clip projects change.
const uniformNotes = (count: number, clipBeats: number, root: number): PlannedNote[] => Array.from({ length: count }, (_, index) => {
  const spacing = clipBeats / count

  return { beat: round(index * spacing), length: round(Math.min(0.5, spacing * 0.9)), pitch: scalePitch(root, index % 11), velocity: 0.6 }
})

const midiClips = (input: { uniform: Uniform | undefined; archetype: MidiArchetype; startBar: number; random: Random; root: number }): PlannedClip[] => {
  const { uniform, archetype, startBar, random, root } = input
  const wave = random.pick(["sine", "square", "sawtooth", "triangle"] as const)

  if (uniform) {
    return Array.from({ length: uniform.clipsPerTrack }, (_, index) => ({
      kind: "midi", name: `MIDI bar ${index * uniform.clipBars + 1}`, startSec: bars(index * uniform.clipBars), durationSec: bars(uniform.clipBars), wave,
      notes: uniformNotes(uniform.notesPerClip, uniform.clipBars * beatsPerBar, root),
    }))
  }

  const clips: PlannedClip[] = []

  for (let cursor = startBar; cursor < allPlayBars.end; cursor += 4) {
    if (cursor < allPlayBars.start - 4 && random.chance(0.15)) continue
    clips.push({ kind: "midi", name: `${archetype} bar ${cursor + 1}`, startSec: bars(cursor), durationSec: bars(4), wave, notes: notesFor(archetype, 4 * beatsPerBar, root, random) })
  }

  return clips
}

// ---- devices and automation ----

const chainLengths = [0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 4, 4, 5, 6, 7, 8] as const

const ladderChains = (count: number, random: Random): AudioEffectKind[][] => {
  const chains: AudioEffectKind[][] = []
  let deck: AudioEffectKind[] = []

  for (let index = 0; index < count; index += 1) {
    const chain: AudioEffectKind[] = []

    for (const length = random.pick(chainLengths); chain.length < length;) {
      if (deck.length === 0) deck = random.shuffle(effectKinds)
      const next = deck.pop()

      if (next !== undefined && !chain.includes(next)) chain.push(next)
    }

    chains.push(chain)
  }

  return chains
}

// Every effect in the registry must appear somewhere (tracks, groups, returns or master). A kind the draw missed goes on the track with the shortest chain.
const ensureEveryEffect = (chains: AudioEffectKind[][], alreadyUsed: ReadonlySet<AudioEffectKind>) => {
  const used = new Set([...alreadyUsed, ...chains.flat()])

  for (const kind of effectKinds) {
    if (used.has(kind)) continue
    const shortest = chains.reduce((best, chain) => chain.length < best.length ? chain : best, at(chains, 0))

    if (shortest.length >= 8) throw new Error(`No room to place the "${kind}" effect.`)
    shortest.push(kind)
    used.add(kind)
  }
}

const wave = (points: number, spanSec: number, random: Random, cycles: number) => Array.from({ length: points }, (_, index) => {
  const progress = index / points

  return {
    timeSec: round(progress * spanSec),
    value: round(0.5 + 0.4 * Math.sin(progress * Math.PI * 2 * cycles + random.range(0, 0.2)), 3),
    interpolation: "linear" as const,
  }
})

const laneOf = (device: number | null, parameterId: string, mode: PlannedLane["mode"], points: number, random: Random, cycles: number): PlannedLane => ({
  device, parameterId, mode, points: wave(points, bars(arrangementBars), random, cycles).map((point) => ({ ...point, value: mode === "volume-factor" ? round(0.6 + 0.4 * point.value) : point.value })),
})

// volume, pan and the first parameter of the first two devices.
const standardLanes = (effects: readonly AudioEffectKind[], points: number, random: Random, cycles: number): PlannedLane[] => {
  const lanes = [laneOf(null, "volume", "volume-factor", points, random, cycles), laneOf(null, "pan", "pan", points, random, cycles)]

  for (const [index, kind] of effects.slice(0, 2).entries()) {
    const parameterId = firstAutomationParameter(kind)

    if (parameterId) lanes.push(laneOf(index, parameterId, "ratio", points, random, cycles))
  }

  return lanes
}

const ladderLanes = (effects: readonly AudioEffectKind[], heavy: boolean, random: Random): PlannedLane[] => {
  if (heavy) return standardLanes(effects, 1000, random, 40)

  const lanes: PlannedLane[] = []

  if (random.chance(0.5)) lanes.push(laneOf(null, "volume", "volume-factor", random.int(4, 16), random, 1.5))

  if (effects.length > 0 && random.chance(0.15)) {
    const parameterId = firstAutomationParameter(at(effects, 0))

    if (parameterId) lanes.push(laneOf(0, parameterId, "ratio", random.int(300, 1000), random, 25))
  }

  return lanes
}

// ---- the plan ----

const sampleKeysFor = (kind: InstrumentKind, ordinal: number): string[] => {
  if (kind === "synth") return []

  if (kind === "drum-rack") return Array.from({ length: 8 }, (_, pad) => `sample-${((ordinal * 3 + pad) % sampleAssetCount) & ~1}`)

  return [`sample-${(ordinal * 2 + 1) % sampleAssetCount}`]
}

const stagedVolume = (trackCount: number, random: Random, trimDb: number) => {
  const base = Math.min(1, Math.max(0.04, 0.18 / (0.1 * Math.sqrt(trackCount))))

  return round(Math.min(1.5, base * random.range(0.8, 1.2) * 10 ** (trimDb / 20)))
}

export const planProject = (spec: ProjectSpec, options: PlanOptions = defaultPlanOptions): ProjectPlan => {
  const random = createRandom(childSeed(spec.seed, "plan"))
  const total = spec.tracks
  const instrumentCount = total === 6 ? 4 : Math.floor(total / 2)
  const audioCount = total - instrumentCount
  const groupCount = spec.uniform ? 0 : Math.floor(total / 16)
  const returnCount = spec.uniform ? 0 : total >= 30 ? 3 : 1

  const kinds: ("audio" | "instrument")[] = []
  let audioLeft = audioCount
  let instrumentLeft = instrumentCount

  for (let index = 0; index < total; index += 1) {
    const audio = audioLeft > 0 && (instrumentLeft === 0 || index % 2 === 0)
    kinds.push(audio ? "audio" : "instrument")

    if (audio) audioLeft -= 1
    else instrumentLeft -= 1
  }

  const pool = clipAssetPool(spec, audioCount)
  const longKeys = spec.uniform ? [] : total >= 60 ? ["long-0", "long-1"] : ["long-0"]
  const longAssets = [longAsset("long-0", 48_000, 2, 600, spec.seed), longAsset("long-1", 44_100, 1, 720, spec.seed + 1)].filter((asset) => longKeys.includes(asset.key))
  const samples = sampleAssets(spec.seed)
  const needsSamples = instrumentCount > 0

  const chains = spec.uniform
    ? Array.from({ length: total }, () => Array.from({ length: spec.uniform?.devicesPerTrack ?? 0 }, (_, index) => at(uniformDeviceCycle, index)))
    : ladderChains(total, random)

  const masterEffects = spec.uniform ? [] : [...masterChain]
  const fixedChains = new Set<AudioEffectKind>([...masterEffects, ...groupChain, ...returnChains.flat()])

  if (!spec.uniform) ensureEveryEffect(chains, fixedChains)

  const heavyTracks = new Set(spec.uniform ? [] : random.shuffle(Array.from({ length: total }, (_, index) => index)).slice(0, Math.max(1, Math.floor(total / 20))))
  const memberStart = 6
  const memberSpan = groupCount > 0 ? Math.ceil((total - memberStart) / groupCount) : 1

  const tracks: PlannedTrack[] = []
  const trackRandom = (index: number) => createRandom(childSeed(spec.seed, `track-${index}`))
  let audioOrdinal = 0
  let instrumentOrdinal = 0
  const arpeggiatorDeck = random.shuffle(arpeggiatorPatterns)

  for (let index = 0; index < total; index += 1) {
    const own = trackRandom(index)
    const trackKind = at(kinds, index)
    const effects = at(chains, index)
    const groupKey = groupCount > 0 && index >= memberStart ? `group-${Math.floor((index - memberStart) / memberSpan)}` : null
    const startBar = spec.uniform ? 0 : own.pick([0, 0, 8, 16, 32, 48, 64, 80, 96])
    const noSends: PlannedTrack["sends"] = []
    const common = { name: `T${trackLabel(index)}`, role: "track" as const, groupKey, pan: round(own.range(-0.6, 0.6), 2), volume: stagedVolume(total, own, options.trimDb), sends: noSends }

    const lanes = spec.uniform
      ? (spec.uniform.automationPointsPerLane > 0 ? standardLanes(effects, spec.uniform.automationPointsPerLane, own, 6) : [])
      : ladderLanes(effects, heavyTracks.has(index), own)

    const sends = returnCount > 0 && own.chance(trackKind === "audio" ? 0.3 : 0.15)
      ? Array.from({ length: own.int(1, Math.min(2, returnCount)) }, (_, send) => ({ returnKey: `return-${send}`, amount: round(own.range(0.1, 0.35), 2) }))
      : []

    if (trackKind === "audio") {
      const ordinal = audioOrdinal
      audioOrdinal += 1
      const isLong = !spec.uniform && (ordinal === 0 || (total >= 60 && ordinal === Math.floor(audioCount / 2)))
      // Lanes 2 and 4 hold the clips the drag interactions grab; they start at bar 1 and are long enough to have a title bar on screen.
      const archetype: AudioArchetype = isLong ? "long" : index === 2 || index === 4 ? "sections" : own.pick(audioArchetypes)
      const longKey = isLong ? longKeys[ordinal === 0 ? 0 : 1] : undefined

      const clips = spec.uniform
        ? uniformAudioClips(spec.uniform, pool, ordinal)
        : ladderAudioClips(archetype, [...pool, ...longAssets], longKey, index === 2 || index === 4 ? 0 : startBar, own)

      tracks.push({ ...common, key: `track-${index}`, trackKind, archetype: spec.uniform ? "uniform" : archetype, effects, sends, lanes, clips })
    } else {
      const ordinal = instrumentOrdinal
      instrumentOrdinal += 1
      const kind = at(instrumentKinds, ordinal % instrumentKinds.length)
      const archetype: MidiArchetype = kind === "drum-rack" ? (ordinal % 2 === 0 ? "drums" : "sparse") : at(midiArchetypes, Math.floor(ordinal / instrumentKinds.length) % midiArchetypes.length)
      const root = own.pick([36, 43, 48, 55, 60])

      tracks.push({
        ...common,
        key: `track-${index}`, trackKind, archetype: spec.uniform ? "uniform" : archetype, effects, sends, lanes,
        instrument: { kind, sampleKeys: sampleKeysFor(kind, ordinal) },
        arpeggiator: archetype === "arp" ? { pattern: at(arpeggiatorDeck, ordinal % arpeggiatorDeck.length), rate: own.pick(arpeggiatorRates) } : undefined,
        clips: midiClips({ uniform: spec.uniform, archetype, startBar, random: own, root }),
      })
    }
  }

  for (let group = 0; group < groupCount; group += 1) {
    tracks.push({ key: `group-${group}`, name: `Group ${group + 1}`, trackKind: "audio", role: "group", archetype: "group", groupKey: null, volume: 1, pan: 0, effects: groupChain, sends: [], lanes: [], clips: [] })
  }

  for (let index = 0; index < returnCount; index += 1) {
    tracks.push({ key: `return-${index}`, name: `Return ${String.fromCharCode(65 + index)}`, trackKind: "audio", role: "return", archetype: "return", groupKey: null, volume: 0.5, pan: 0, effects: at(returnChains, index), sends: [], lanes: [], clips: [] })
  }

  const assets = [...(audioCount > 0 ? pool : []), ...longAssets, ...(needsSamples ? samples : [])]
  const usedKeys = new Set(tracks.flatMap((track) => [...track.clips.flatMap((clip) => clip.kind === "audio" ? [clip.assetKey] : []), ...(track.instrument?.sampleKeys ?? [])]))

  // An asset no clip or instrument uses would only add weight, so it is not generated.
  return { spec, tempoBpm: projectTempoBpm, tracks, assets: assets.filter((asset) => usedKeys.has(asset.key)), masterEffects, masterVolume: 0.8 }
}

// ---- what a plan holds ----

export const planCounts = (plan: ProjectPlan) => {
  const clips = plan.tracks.flatMap((track) => track.clips)
  const lanes = plan.tracks.flatMap((track) => track.lanes)
  const instruments = new Set(plan.tracks.flatMap((track) => track.instrument ? [track.instrument.kind] : []))
  const effects = new Set([...plan.masterEffects, ...plan.tracks.flatMap((track) => track.effects)])

  return {
    tracks: plan.tracks.filter((track) => track.role === "track").length,
    groups: plan.tracks.filter((track) => track.role === "group").length,
    returns: plan.tracks.filter((track) => track.role === "return").length,
    audioClips: clips.filter((clip) => clip.kind === "audio").length,
    midiClips: clips.filter((clip) => clip.kind === "midi").length,
    notes: clips.reduce((total, clip) => total + (clip.kind === "midi" ? clip.notes.length : 0), 0),
    devices: plan.tracks.reduce((total, track) => total + track.effects.length, 0) + plan.masterEffects.length,
    instruments: instruments.size,
    effectKindsUsed: effects.size,
    lanes: lanes.length,
    automationPoints: lanes.reduce((total, lane) => total + lane.points.length, 0),
    clipAssets: plan.assets.filter((asset) => asset.use === "clip").length,
    sampleAssets: plan.assets.filter((asset) => asset.use === "sample").length,
    sends: plan.tracks.reduce((total, track) => total + track.sends.length, 0),
  }
}

// Throws when the plan would not cover what was asked: every instrument, every effect, a 5-minute arrangement, all tracks sounding together.
export const assertPlanCoverage = (plan: ProjectPlan) => {
  const counts = planCounts(plan)

  if (plan.spec.uniform) return

  if (counts.effectKindsUsed !== effectKinds.length) throw new Error(`Plan uses ${counts.effectKindsUsed} of ${effectKinds.length} effects.`)

  const midiTracks = plan.tracks.filter((track) => track.trackKind === "instrument").length

  if (midiTracks >= instrumentKinds.length && counts.instruments !== instrumentKinds.length) throw new Error(`Plan uses ${counts.instruments} of ${instrumentKinds.length} instruments.`)

  const sounding = plan.tracks.filter((track) => track.role === "track").every((track) => track.clips.some((clip) => clip.startSec < bars(allPlayBars.start + 1) && clip.startSec + clip.durationSec > bars(allPlayBars.end - 1)) || track.clips.some((clip) => clip.startSec >= bars(allPlayBars.start) && clip.startSec < bars(allPlayBars.end)))

  if (!sounding) throw new Error("A track is silent during the section where everything plays.")

  const assetKeys = new Set(plan.assets.map((asset) => asset.key))

  // A track that is meant to sound must have something to play it: clips for audio, an instrument with its samples and notes for MIDI.
  for (const track of plan.tracks.filter((candidate) => candidate.role === "track")) {
    if (track.trackKind === "audio" && !track.clips.some((clip) => clip.kind === "audio")) throw new Error(`${track.name}: an audio track has no audio clip.`)

    if (track.trackKind === "instrument") {
      if (!track.instrument) throw new Error(`${track.name}: a MIDI track has no instrument.`)

      if (!track.clips.some((clip) => clip.kind === "midi" && clip.notes.length > 0)) throw new Error(`${track.name}: a MIDI track has no notes.`)

      if (track.instrument.kind !== "synth" && track.instrument.sampleKeys.length === 0) throw new Error(`${track.name}: a ${track.instrument.kind} has no sample.`)
    }

    for (const key of [...track.instrument?.sampleKeys ?? [], ...track.clips.flatMap((clip) => clip.kind === "audio" ? [clip.assetKey] : [])]) {
      if (!assetKeys.has(key)) throw new Error(`${track.name}: asset ${key} is not in the plan.`)
    }
  }

  for (const track of plan.tracks) {
    for (const clip of track.clips) {
      if (clip.kind === "midi" && clip.notes.length > 500) throw new Error(`${track.name}: a MIDI clip has ${clip.notes.length} notes; the format allows 500.`)
    }

    for (const lane of track.lanes) {
      if (lane.points.length > 1000) throw new Error(`${track.name}: an automation lane has ${lane.points.length} points; one action carries 1000.`)
    }
  }
}
