// The engine limits a stress project can reach, each with where it is enforced, and a prediction from the plan of which ones a project exceeds.
// A limit is data about the app as it is today; nothing here changes one. "predict" is what the plan alone can tell; the run records what the app really did.
import { isOwnedProcessorKind } from "@daw-browser/shared"
import type { PlannedClip, ProjectPlan } from "./plan"

export type Limit = {
  readonly id: string
  readonly limit: number
  readonly where: string
  // What a user sees when a project goes over, read from the code path that reports it.
  readonly outcome: string
  readonly measure: (plan: ProjectPlan) => number
}

const channelCount = (plan: ProjectPlan) => plan.tracks.length
const processorKindCount = (plan: ProjectPlan, kind: string) => [...plan.tracks.flatMap((track) => track.effects), ...plan.masterEffects].filter((effect) => effect === kind).length

// Seconds a note or clip starts at, for the busiest-window estimate.
const startTimes = (plan: ProjectPlan) => plan.tracks.flatMap((track) => track.clips.flatMap((clip): number[] => clip.kind === "midi"
  ? clip.notes.map((note) => clip.startSec + note.beat * 60 / plan.tempoBpm)
  : [clip.startSec]))

// The most schedule events one 0.1 s window can hold: a note is a note-on and a note-off (two events), an audio clip start is one source.
// The estimate ignores automation and arpeggiator expansion, so it is a lower bound; the app compiles the real schedule.
export const peakEventsInMinimumWindow = (plan: ProjectPlan) => {
  const minimumWindowSec = 0.1
  const times = startTimes(plan).toSorted((a, b) => a - b)
  let peak = 0

  for (let low = 0, high = 0; high < times.length; high += 1) {
    while ((times[high] ?? 0) - (times[low] ?? 0) >= minimumWindowSec) low += 1
    peak = Math.max(peak, high - low + 1)
  }

  return peak * 2
}

const overlap = (clips: readonly PlannedClip[]) => {
  const edges = clips.flatMap((clip) => [[clip.startSec, 1], [clip.startSec + clip.durationSec, -1]] as const).toSorted((a, b) => a[0] - b[0] || a[1] - b[1])
  let live = 0
  let peak = 0

  for (const [, change] of edges) {
    live += change
    peak = Math.max(peak, live)
  }

  return peak
}

export const limits: readonly Limit[] = [
  { id: "graph nodes", limit: 64, where: "native/audio-core/src/audio_core_internal.h:78; packages/audio-engine/src/portable-wasm-protocol.ts:30 (check portable-session-compiler.ts:680)", outcome: "Play refused: notice \"Playback is unavailable: The portable graph exceeds the node capacity.\" (portable-playback-session.ts:33, shown through Timeline.tsx:814); no other engine takes over in the browser", measure: (plan) => channelCount(plan) + 1 },
  { id: "graph edges", limit: 256, where: "audio_core_internal.h:79; portable-wasm-protocol.ts:31 (check portable-session-compiler.ts:682)", outcome: "Same refusal, \"exceeds the edge capacity\"", measure: (plan) => channelCount(plan) + plan.tracks.reduce((total, track) => total + track.sends.length, 0) },
  { id: "processors", limit: 512, where: "audio_core_internal.h:80 (the core rejects a larger prepare with CAPACITY_EXCEEDED, audio_core_graph_prepare.cpp:130)", outcome: "The core refuses the graph prepare; the app reports the session as unable to start", measure: (plan) => plan.tracks.reduce((total, track) => total + track.effects.length, plan.masterEffects.length) },
  { id: "reverb processors", limit: 32, where: "packages/audio-engine/src/backends/portable-wasm-capabilities.ts:38 (check portable-session-compiler.ts:688); core per-kind cap audio_core_internal.h:91", outcome: "Refusal naming the 32-Reverb capacity", measure: (plan) => processorKindCount(plan, "reverb") },
  { id: "delay processors", limit: 32, where: "audio_core_internal.h:90", outcome: "The core refuses the prepare", measure: (plan) => processorKindCount(plan, "delay") },
  { id: "limiter processors", limit: 32, where: "audio_core_internal.h:92", outcome: "The core refuses the prepare", measure: (plan) => processorKindCount(plan, "limiter") },
  { id: "gate processors", limit: 32, where: "audio_core_internal.h:93", outcome: "The core refuses the prepare", measure: (plan) => processorKindCount(plan, "gate") },
  { id: "compressor processors", limit: 32, where: "audio_core_internal.h:94", outcome: "The core refuses the prepare", measure: (plan) => processorKindCount(plan, "compressor") },
  { id: "spectral processors", limit: 32, where: "audio_core_internal.h:109", outcome: "The core refuses the prepare", measure: (plan) => processorKindCount(plan, "spectral") },
  { id: "processors per track", limit: 32, where: "native/audio-core/include/daw/audio_core.h:21", outcome: "The core refuses the prepare", measure: (plan) => Math.max(0, ...plan.tracks.map((track) => track.effects.length)) },
  { id: "audio assets (incl. 128 Drum Rack slots)", limit: 256, where: "audio_core.h:185; portable-wasm-protocol.ts:34; message at portable-session-sources.ts:129", outcome: "The clips whose file did not fit are left out and listed as unplayable; the rest plays", measure: (plan) => plan.assets.length + 128 },
  { id: "live static worklets", limit: 64, where: "packages/audio-engine/src/effects/processor-release-contract.ts:2; live-worklet-budget.ts:29", outcome: "Throws \"Live processing is limited to 64 static worklets\" when the live Web Audio chains are built (effect panels and live monitoring); playback goes through the portable core and is not counted", measure: (plan) => plan.tracks.reduce((total, track) => total + track.effects.filter(isOwnedProcessorKind).length, plan.masterEffects.filter(isOwnedProcessorKind).length) },
  { id: "simultaneous audio sources", limit: 256, where: "audio_core_internal.h:67; portable-session-sources.ts:171", outcome: "Refusal \"Portable source schedule exceeds the 256-event capacity\"; the schedule window is halved first (portable-playback-assets.ts:236) down to 0.1 s", measure: (plan) => overlap(plan.tracks.flatMap((track) => track.clips.filter((clip) => clip.kind === "audio"))) },
  { id: "schedule events in 0.1 s", limit: 256, where: "portable-playback-assets.ts:214-215 and :236-245; portable-wasm-protocol.ts:24,745", outcome: "After halving the window to 0.1 s: \"The schedule holds N events in 0.10 s, more than the 256 the audio engine takes.\"", measure: peakEventsInMinimumWindow },
]

export type LimitReading = { readonly id: string; readonly measured: number; readonly limit: number; readonly exceeded: boolean }

export const predictLimits = (plan: ProjectPlan): LimitReading[] => limits.map((entry) => {
  const measured = entry.measure(plan)

  return { id: entry.id, measured, limit: entry.limit, exceeded: measured > entry.limit }
})

// Playback is expected to be refused when any limit other than the worklet budget (which playback does not use) is exceeded.
export const expectedPlayback = (plan: ProjectPlan) => predictLimits(plan).filter((reading) => reading.exceeded && reading.id !== "live static worklets" && reading.id !== "audio assets (incl. 128 Drum Rack slots)")
