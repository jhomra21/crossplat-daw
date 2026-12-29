import {
  collectTrackDescendantIds,
  externalAutomationParameterId,
  parseExternalAutomationParameterId,
  createAudioEffectInstanceId,
  createLocalClipId,
  createLocalTrackId,
  duplicateTrackInstrumentParams,
  granularAutomationKey,
  instrumentAutomationKey,
  parseGranularAutomationKey,
  parseInstrumentAutomationKey,
  parseSynthAutomationKey,
  synthAutomationKey,
  type AutomationEnvelope,
} from '@daw-browser/shared'
import { buildClipHistorySnapshot } from '~/lib/clip-history-snapshot'
import type { ExternalSidechainRoute, Track } from '@daw-browser/timeline-core/types'

import { buildTrackDeleteHistoryEntry } from './builders'
import { rebaseTrackAutomationEnvelope } from './history-persistence'
import { buildTrackRoutingHistorySnapshot, getTrackHistoryRef } from './refs'
import { duplicateExternalDevice } from './track-duplicate-devices'
import type { ExternalDeviceSnapshot, HistoryEntry, TrackEffectSnapshot } from './types'

type TrackDuplicateEntry = Extract<HistoryEntry, { type: 'track-duplicate' }>

// "Keys" becomes "Keys 2" and "Track 3" becomes "Track 4"; a taken name moves on to the next number.
export const duplicateTrackName = (name: string, takenNames: ReadonlySet<string>) => {
  const [, base = name, number] = /^(.*\S) (\d+)$/.exec(name) ?? []
  let next = number === undefined ? 2 : Number(number) + 1

  while (takenNames.has(`${base} ${next}`)) next += 1

  return `${base} ${next}`
}

// The tracks a copy of this one takes along: the track itself and, for a group, everything inside it, in track order.
export const trackDuplicateBlock = (tracks: readonly Track[], rootId: Track['id']) => {
  const ids = new Set([rootId, ...collectTrackDescendantIds(tracks, rootId)])

  return tracks.filter((track) => ids.has(track.id))
}

// Rebuilds a device automation id around the copy's device instance. The track id in it is rebased when the copy exists.
const remapParameterInstance = (parameterId: string, instanceIds: ReadonlyMap<string, string>) => {
  const mapped = (instanceId: string) => instanceIds.get(instanceId) ?? instanceId
  const sampler = parseInstrumentAutomationKey(parameterId)

  if (sampler) return instrumentAutomationKey(sampler.trackId, mapped(sampler.instanceId), sampler.parameterId)
  const granular = parseGranularAutomationKey(parameterId)

  if (granular) return granularAutomationKey(granular.trackId, mapped(granular.instanceId), granular.parameterId)
  const synth = parseSynthAutomationKey(parameterId)

  if (synth) return synthAutomationKey(synth.trackId, mapped(synth.instanceId), synth.parameterId)
  const external = parseExternalAutomationParameterId(parameterId)

  return external ? externalAutomationParameterId(mapped(external.instanceId), external.parameterId) : parameterId
}

const duplicateEffects = (effects: TrackEffectSnapshot | undefined, instanceIds: Map<string, string>): TrackEffectSnapshot | undefined => {
  if (!effects) return undefined

  const audioEffects = effects.audioEffects?.map((effect) => {
    if (!effect.instanceId) return effect
    const instanceId = createAudioEffectInstanceId()
    instanceIds.set(effect.instanceId, instanceId)

    return { ...effect, instanceId }
  })

  const instrument = effects.instrument && duplicateTrackInstrumentParams(effects.instrument)

  if (effects.instrument && instrument) instanceIds.set(effects.instrument.instanceId, instrument.instanceId)

  return { ...effects, audioEffects, instrument }
}

// A track made in one go with its devices and clips. It is the same whole-track step as a copy: redo creates the track, undo removes it.
export const buildCreatedTrackHistoryEntry = (input: {
  projectId: string
  track: Track
  tracks: Track[]
  effects?: TrackEffectSnapshot
  clips: readonly Extract<HistoryEntry, { type: 'clip-create' }>[]
}): TrackDuplicateEntry => {
  const { data } = buildTrackDeleteHistoryEntry({ ...input, track: { ...input.track, clips: [] } })
  const clips = input.clips.map((entry) => entry.data.clip)

  return {
    type: 'track-duplicate',
    projectId: input.projectId,
    data: {
      ...data,
      clips: clips.map(({ currentId: _currentId, ...clip }) => clip),
      recreatedTrackId: input.track.id,
      recreatedClips: clips.flatMap((clip) => clip.currentId ? [{ clipRef: clip.clipRef, clipId: clip.currentId }] : []),
    },
  }
}

// One copy per track of the block, the copy of the group first: its track-duplicate entry, then one external-device-change per VST3 it takes
// along, in chain order. Replay runs them in that order and undoes them last to first, so a plug-in is never put on a track that is not there.
// Each copy has its own refs, so nothing in it points back at the original
// except what the original points at outside the block (its group, its sends, its sidechain source).
export const buildTrackDuplicateEntries = (input: {
  projectId: string
  tracks: readonly Track[]
  block: readonly Track[]
  effects: ReadonlyMap<Track['id'], TrackEffectSnapshot>
  automation: readonly AutomationEnvelope[]
  sidechainRoutes: readonly ExternalSidechainRoute[]
  devices: ReadonlyMap<Track['id'], readonly ExternalDeviceSnapshot[]>
}): HistoryEntry[][] => {
  const tracks = [...input.tracks]
  const takenNames = new Set(tracks.map((track) => track.name))
  const refByOriginalId = new Map(input.block.map((track) => [track.id, createLocalTrackId()]))
  const refOf = (trackId: Track['id']) => refByOriginalId.get(trackId) ?? getTrackHistoryRef(tracks.find((track) => track.id === trackId))
  const blockEndIndex = Math.max(...input.block.map((track) => tracks.indexOf(track))) + 1

  return input.block.map((original, offset): HistoryEntry[] => {
    const instanceIds = new Map<string, string>()
    const name = duplicateTrackName(original.name, takenNames)
    takenNames.add(name)
    const routing = buildTrackRoutingHistorySnapshot(original, tracks)
    const trackRef = refByOriginalId.get(original.id) ?? ''
    const effects = duplicateEffects(input.effects.get(original.id), instanceIds)

    const devices = (input.devices.get(original.id) ?? []).map((snapshot): HistoryEntry => {
      const copy = duplicateExternalDevice(snapshot, crypto.randomUUID())
      instanceIds.set(snapshot.processor.instanceId, copy.processor.instanceId)

      return { type: 'external-device-change', projectId: input.projectId, data: { trackRef, instanceId: copy.processor.instanceId, before: null, after: copy } }
    })

    const duplicate: TrackDuplicateEntry = {
      type: 'track-duplicate',
      projectId: input.projectId,
      data: {
        track: {
          trackRef,
          index: blockEndIndex + offset,
          name,
          volume: original.volume,
          pan: original.pan,
          muted: original.muted,
          soloed: original.soloed,
          kind: original.kind,
          channelRole: original.channelRole,
          groupRef: original.groupId ? refOf(original.groupId) : undefined,
          collapsed: original.collapsed,
          color: original.color,
          routing: {
            sends: routing.sends.map((send) => {
              const target = tracks.find((track) => getTrackHistoryRef(track) === send.targetTrackRef)

              return target ? { ...send, targetTrackRef: refOf(target.id) } : send
            }),
            outputTargetRef: original.outputTargetId ? refOf(original.outputTargetId) : undefined,
          },
        },
        clips: original.clips.map((clip) => ({ ...buildClipHistorySnapshot(clip), clipRef: createLocalClipId() })),
        effects,
        automation: input.automation
          .filter((envelope) => envelope.target.kind === 'track' && envelope.target.trackId === original.id)
          .map((envelope) => rebaseTrackAutomationEnvelope({
            ...envelope,
            id: crypto.randomUUID(),
            target: envelope.target.kind === 'track' && envelope.target.effectInstanceId
              ? { ...envelope.target, effectInstanceId: instanceIds.get(envelope.target.effectInstanceId) ?? envelope.target.effectInstanceId }
              : envelope.target,
            parameterId: remapParameterInstance(envelope.parameterId, instanceIds),
          }, trackRef)),
        // A copy takes the sidechain its original listens to. As a source it would feed an effect that has one source already.
        sidechainRoutes: input.sidechainRoutes
          .filter((route) => route.targetTrackId === original.id)
          .map((route) => ({
            sourceTrackRef: refOf(route.sourceTrackId),
            targetTrackRef: trackRef,
            effectInstanceId: instanceIds.get(route.effectInstanceId) ?? route.effectInstanceId,
          })),
      },
    }

    return [duplicate, ...devices]
  })
}
