// Page side of the automation follow check (driver: automation-follow.browser.test.ts). The real Timeline holds one ramp on each
// kind of control: the master and a track fader (mixer), a compressor threshold (effect), a synth cutoff and a sampler cutoff.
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
  createDefaultSamplerParams,
  createDefaultSynthParams,
  createInstrumentInstanceId,
  instrumentAutomationKey,
  synthAutomationKey,
  type AutomationEnvelope,
  type AutomationTargetIdentity,
  type SamplerZone,
} from '@daw-browser/shared'
import Timeline from '~/components/Timeline'
import { AppPreferencesProvider } from '~/context/app-preferences'
import { MidiAccessProvider } from '~/context/midi-access'
import { setLocalAutomationEnvelope } from '~/lib/local-automation'
import { setLocalEffectInstance } from '~/lib/local-effects'
import { createLocalAsset } from '~/lib/local-assets'
import { createLocalProject } from '~/lib/local-project-db'
import { defaultAppPreferences } from '~/lib/preferences/app-preferences'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const sampleRate = 8000
const assetSec = 8

const toneWav = () => {
  const frames = sampleRate * assetSec
  const bytes = new DataView(new ArrayBuffer(44 + frames * 2))
  const text = (offset: number, value: string) => [...value].forEach((character, index) => bytes.setUint8(offset + index, character.charCodeAt(0)))

  text(0, 'RIFF'); bytes.setUint32(4, 36 + frames * 2, true); text(8, 'WAVEfmt ')
  bytes.setUint32(16, 16, true); bytes.setUint16(20, 1, true); bytes.setUint16(22, 1, true)
  bytes.setUint32(24, sampleRate, true); bytes.setUint32(28, sampleRate * 2, true); bytes.setUint16(32, 2, true); bytes.setUint16(34, 16, true)
  text(36, 'data'); bytes.setUint32(40, frames * 2, true)

  for (let frame = 0; frame < frames; frame++) bytes.setInt16(44 + frame * 2, Math.round(Math.sin(frame * 2 * Math.PI * 220 / sampleRate) * 16_000), true)

  return new File([bytes.buffer], 'tone.wav', { type: 'audio/wav' })
}

// Stored params are JSON, so they hold no undefined-valued keys.
const stored = <Params,>(params: Params): Params => JSON.parse(JSON.stringify(params))

const runFixture = async () => {
  const project = await createLocalProject(`Automation follow ${crypto.randomUUID()}`)
  const projectId = project.id
  const repository = createLocalTimelineRepository(projectId)
  const audio = await repository.createTrack({ id: 'audio', name: 'Audio', kind: 'audio' })
  const keys = await repository.createTrack({ id: 'keys', name: 'Keys', kind: 'instrument' })
  const sampler = await repository.createTrack({ id: 'sampler', name: 'Sampler', kind: 'instrument' })
  const asset = await createLocalAsset({ projectId, file: toneWav(), metadata: { sourceKind: 'upload', durationSec: assetSec, sampleRate, channelCount: 1 } })

  await repository.createClip({
    id: 'tone', trackId: audio.id, startSec: 0, duration: assetSec,
    sourceKind: 'upload', sourceAssetKey: asset.id, sourceDurationSec: assetSec, sourceSampleRate: sampleRate, sourceChannelCount: 1,
  })

  const synthInstance = createInstrumentInstanceId()
  const samplerInstance = createInstrumentInstanceId()
  const compressor = createAudioEffectInstanceId()

  const zone: SamplerZone = {
    id: 'zone-1',
    sample: { assetKey: asset.id, name: 'tone.wav', url: URL.createObjectURL(toneWav()), sourceKind: 'upload', source: { durationSec: assetSec, sampleRate, channelCount: 1 } },
    keyLow: 0, keyHigh: 127, velocityLow: 1, velocityHigh: 127, rootNote: 60, tuneCents: 0, gain: 1, pan: 0,
    roundRobinGroup: 0, roundRobinIndex: 0, playbackMode: 'one-shot', startSec: 0, endSec: assetSec, crossfadeSec: 0, chokeGroup: 0, envelopeMode: 'trigger',
  }

  await setLocalEffectInstance(projectId, keys.id, 'instrument', stored({ kind: 'synth', instanceId: synthInstance, params: createDefaultSynthParams() }), { instanceId: createAudioEffectInstanceId() })
  await setLocalEffectInstance(projectId, sampler.id, 'instrument', stored({ kind: 'sampler', instanceId: samplerInstance, params: { ...createDefaultSamplerParams(), zones: [zone] } }), { instanceId: createAudioEffectInstanceId() })
  await setLocalEffectInstance(projectId, audio.id, 'compressor', createDefaultCompressorParams(), { instanceId: compressor })

  // Every control ramps from `from` at 0 s to `to` at 4 s.
  const ramp = async (identity: AutomationTargetIdentity, parameterId: string, from: number, to: number, effectInstanceId?: string, key?: string) => {
    const target = createAutomationTarget(identity, effectInstanceId)
    const targetKey = key ?? automationTargetKey(target, parameterId)
    const envelope: AutomationEnvelope = {
      id: targetKey, projectId, target, targetKey, parameterId, enabled: true, updatedAt: 1,
      points: [{ id: `${targetKey}-a`, timeSec: 0, value: from, interpolation: 'linear' }, { id: `${targetKey}-b`, timeSec: 4, value: to, interpolation: 'linear' }],
    }

    await setLocalAutomationEnvelope(projectId, envelope)
  }

  await ramp({ kind: 'master' }, 'volume', 0.4, 1.2)
  await ramp({ kind: 'track', trackId: audio.id }, 'volume', 0.3, 1.3)
  await ramp({ kind: 'track', trackId: audio.id }, 'compressor.thresholdDb', -40, -8, compressor)
  const synthKey = synthAutomationKey(keys.id, synthInstance, 'filter.frequency')
  await ramp({ kind: 'track', trackId: keys.id }, synthKey, 200, 12_000, undefined, synthKey)
  const samplerKey = instrumentAutomationKey(sampler.id, samplerInstance, 'filter.frequency')
  await ramp({ kind: 'track', trackId: sampler.id }, samplerKey, 200, 12_000, undefined, samplerKey)

  history.replaceState(null, '', `?timeline&projectId=${projectId}`)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['session'], null)

  const route = createRootRoute({
    component: () => <QueryClientProvider client={client}>
      <ColorModeProvider>
        <AppPreferencesProvider initialPreferences={{ ...defaultAppPreferences, timeline: { ...defaultAppPreferences.timeline, mixer: true } }}>
          <MidiAccessProvider>
            <Timeline bootstrapIfEmpty={false} dashboardEnabled={false} dashboardView={() => null} setDashboardParam={() => {}} />
          </MidiAccessProvider>
        </AppPreferencesProvider>
      </ColorModeProvider>
    </QueryClientProvider>,
  })

  render(() => <RouterProvider router={createRouter({ routeTree: route, history: createMemoryHistory({ initialEntries: ['/'] }) })} />, document.body)

  while (document.querySelector('[data-timeline-clip-id="tone"]') === null) await sleep(25)
  await sleep(500)
  Object.defineProperty(window, '__browserFixtureReady', { value: true })
}

runFixture().catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
