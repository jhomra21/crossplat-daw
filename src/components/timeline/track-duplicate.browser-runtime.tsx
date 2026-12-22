// Page side of the Duplicate Track E2E (driver: track-duplicate.browser.test.ts).
//
// The real Timeline mounts over a local project: Audio (two clips on one media asset, a compressor, volume automation),
// Keys (a MIDI clip, a synth, a compressor with its threshold automated, the synth's gain automated, mix state and a color)
// and an empty Last track, then the group Bus with two child tracks. The driver clicks a track header, presses Ctrl+D as a real key, and reads the stored rows back.
//
// How Duplicate Track could fail, and the driver check that catches each
// - The copy lands elsewhere than directly below                      -> copy-is-directly-below
// - The copy is not selected afterwards                               -> copy-header-is-selected
// - The copy shares track, clip, device or envelope ids               -> copy-has-its-own-ids
// - Clips lose their timing, notes or media                           -> copy-clips-equal-the-original
// - Mix, color or device parameters are not carried                   -> copy-keeps-mix-and-color, copy-devices-equal-the-original
// - Automation still points at the original track or its devices      -> copy-automation-follows-the-copy
// - An edit on the copy reaches the original                          -> editing-the-copy-leaves-the-original
// - Undo leaves rows of the copy behind, or redo does not restore     -> undo-removes-the-copy, redo-restores-the-copy
// - Ctrl+D with a clip selected duplicates the track instead          -> clip-selected-duplicate-copies-the-clip
// - A group copy leaves its children out, outside it or in the wrong place -> group-copy-takes-its-children-below-the-group
// - A group copy is not selected, or Undo/Redo take it apart            -> group-copy-is-selected, group-undo-removes-all-of-it, group-redo-restores-all-of-it
import '~/index.css'
import { render } from '@solidjs/web'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/solid-router'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { ColorModeProvider } from '@kobalte/core/color-mode'
import {
  automationTargetKey,
  createAudioEffectInstanceId,
  createAutomationTarget,
  createDefaultCompressorParams,
  createDefaultSynthParams,
  createInstrumentInstanceId,
  synthAutomationKey,
  type AutomationEnvelope,
} from '@daw-browser/shared'
import Timeline from '~/components/Timeline'
import { AppPreferencesProvider } from '~/context/app-preferences'
import { MidiAccessProvider } from '~/context/midi-access'
import { createLocalAsset } from '~/lib/local-assets'
import { listLocalEffects, setLocalEffectInstance } from '~/lib/local-effects'
import { loadLocalAutomationEnvelopes, setLocalAutomationEnvelope } from '~/lib/local-automation'
import { createLocalProject } from '~/lib/local-project-db'
import { defaultAppPreferences } from '~/lib/preferences/app-preferences'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// The fixture waits for the page to settle; the product code under test never polls.
const eventually = async (check: () => boolean) => {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return true
    await sleep(25)
  }

  return false
}

const wavFile = () => {
  const sampleRate = 8_000
  const frames = sampleRate
  const bytes = new DataView(new ArrayBuffer(44 + frames * 2))
  const text = (offset: number, value: string) => [...value].forEach((character, index) => bytes.setUint8(offset + index, character.charCodeAt(0)))

  text(0, 'RIFF'); bytes.setUint32(4, 36 + frames * 2, true); text(8, 'WAVEfmt ')
  bytes.setUint32(16, 16, true); bytes.setUint16(20, 1, true); bytes.setUint16(22, 1, true)
  bytes.setUint32(24, sampleRate, true); bytes.setUint32(28, sampleRate * 2, true); bytes.setUint16(32, 2, true); bytes.setUint16(34, 16, true)
  text(36, 'data'); bytes.setUint32(40, frames * 2, true)

  for (let index = 0; index < frames; index += 1) bytes.setInt16(44 + index * 2, Math.round(0.3 * 32767 * Math.sin(2 * Math.PI * 220 * index / sampleRate)), true)

  return { file: new File([bytes.buffer], 'duplicate.wav', { type: 'audio/wav' }), sampleRate, durationSec: 1 }
}

const main = async () => {
  const project = await createLocalProject(`Duplicate track ${crypto.randomUUID()}`)
  const projectId = project.id
  const repository = createLocalTimelineRepository(projectId)
  const audio = await repository.createTrack({ name: 'Audio', kind: 'audio' })
  const keys = await repository.createTrack({ name: 'Keys', kind: 'instrument', volume: 0.7, pan: -0.25, muted: true, color: 'track-blue' })
  await repository.createTrack({ name: 'Last', kind: 'audio' })
  const bus = await repository.createTrack({ name: 'Bus', kind: 'audio', channelRole: 'group' })
  await repository.createTrack({ name: 'Child A', kind: 'audio', groupId: bus.id })
  await repository.createTrack({ name: 'Child B', kind: 'audio', groupId: bus.id })
  const source = wavFile()
  const asset = await createLocalAsset({ projectId, file: source.file, metadata: { sourceKind: 'upload', durationSec: source.durationSec, sampleRate: source.sampleRate, channelCount: 1 } })

  for (const [id, startSec] of [['audio-a', 0], ['audio-b', 2]] as const) {
    await repository.createClip({
      id, trackId: audio.id, startSec, duration: 1, name: id, sourceKind: 'upload', sourceAssetKey: asset.id,
      sourceDurationSec: source.durationSec, sourceSampleRate: source.sampleRate, sourceChannelCount: 1,
      fades: { fadeInSec: 0.1, fadeOutSec: 0.2, fadeInCurve: 0, fadeOutCurve: 0 },
    })
  }

  await repository.createClip({
    id: 'midi', trackId: keys.id, startSec: 1, duration: 2, name: 'Keys clip',
    midi: { wave: 'sine', notes: [{ id: 'n1', beat: 0, length: 1, pitch: 60, velocity: 0.8 }, { id: 'n2', beat: 1, length: 1, pitch: 64, velocity: 0.6 }] },
  })

  const synthInstance = createInstrumentInstanceId()
  const keysCompressor = createAudioEffectInstanceId()
  const audioCompressor = createAudioEffectInstanceId()
  await setLocalEffectInstance(projectId, keys.id, 'instrument', { kind: 'synth', instanceId: synthInstance, params: createDefaultSynthParams() }, { instanceId: createAudioEffectInstanceId() })
  await setLocalEffectInstance(projectId, keys.id, 'compressor', { ...createDefaultCompressorParams(), thresholdDb: -31, ratio: 5 }, { instanceId: keysCompressor })
  await setLocalEffectInstance(projectId, audio.id, 'compressor', { ...createDefaultCompressorParams(), thresholdDb: -12 }, { instanceId: audioCompressor })

  const envelope = (id: string, trackId: string, parameterId: string, effectInstanceId?: string): AutomationEnvelope => {
    const target = createAutomationTarget({ kind: 'track', trackId }, effectInstanceId)

    return {
      id, projectId, target, targetKey: automationTargetKey(target, parameterId), parameterId, enabled: true,
      points: [{ id: `${id}-1`, timeSec: 0, value: 0.5, interpolation: 'linear' }, { id: `${id}-2`, timeSec: 4, value: 1, interpolation: 'linear' }],
      updatedAt: 1,
    }
  }

  await setLocalAutomationEnvelope(projectId, envelope('audio-volume', audio.id, 'volume'))
  await setLocalAutomationEnvelope(projectId, { ...envelope('keys-threshold', keys.id, 'compressor.thresholdDb', keysCompressor), points: [{ id: 't1', timeSec: 0, value: -40, interpolation: 'linear' }, { id: 't2', timeSec: 4, value: -10, interpolation: 'linear' }] })
  await setLocalAutomationEnvelope(projectId, envelope('keys-synth-gain', keys.id, synthAutomationKey(keys.id, synthInstance, 'output.gain')))

  history.replaceState(null, '', `?timeline&projectId=${projectId}`)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['session'], null)

  const route = createRootRoute({
    component: () => <QueryClientProvider client={client}>
      <ColorModeProvider>
        <AppPreferencesProvider initialPreferences={defaultAppPreferences}>
          <MidiAccessProvider>
            <Timeline bootstrapIfEmpty={false} dashboardEnabled={false} dashboardView={() => null} setDashboardParam={() => {}} />
          </MidiAccessProvider>
        </AppPreferencesProvider>
      </ColorModeProvider>
    </QueryClientProvider>,
  })

  render(() => <RouterProvider router={createRouter({ routeTree: route, history: createMemoryHistory({ initialEntries: ['/'] }) })} />, document.body)
  await eventually(() => document.querySelector('[data-timeline-clip-id="midi"]') !== null)
  await eventually(() => document.querySelector('[data-project-loading]') === null)
  await sleep(300)

  Object.defineProperty(window, '__duplicateFixture', {
    value: {
      // The stored rows, read the way a reload would: not from the timeline's own state.
      truth: async () => {
        const snapshot = await repository.loadSnapshot()

        return {
          tracks: snapshot.tracks.toSorted((left, right) => left.index - right.index).map(({ id, name, index, volume, pan, muted, soloed, color, kind, groupId, outputTargetId, sends }) => ({ id, name, index, volume, pan: pan ?? 0, muted, soloed, color: color ?? null, kind, groupId: groupId ?? null, outputTargetId: outputTargetId ?? null, sends })),
          clips: snapshot.clips.map(({ id, trackId, name, startSec, duration, sourceAssetKey, fades, midi }) => ({ id, trackId, name, startSec, duration, sourceAssetKey: sourceAssetKey ?? null, fades: fades ?? null, notes: midi?.notes ?? null })),
          effects: (await listLocalEffects(projectId)).map(({ targetId, effect, instanceId, params, index }) => ({ targetId, effect, instanceId: instanceId ?? null, params, index: index ?? null })),
          automation: (await loadLocalAutomationEnvelopes(projectId)).map(({ target, parameterId, targetKey, points }) => ({ target, parameterId, targetKey, points: points.map(({ timeSec, value }) => ({ timeSec, value })) })),
        }
      },
      // An edit of the copy through the stored rows: a device parameter and a clip move.
      editCopy: async (trackId: string, compressorInstanceId: string, clipId: string) => {
        await setLocalEffectInstance(projectId, trackId, 'compressor', { ...createDefaultCompressorParams(), thresholdDb: -3, ratio: 20 }, { instanceId: compressorInstanceId })
        await repository.updateClip({ clipId, startSec: 9 })
      },
      keysCompressor,
    },
  })

  Object.defineProperty(window, '__browserFixtureReady', { value: true })
}

main().catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
