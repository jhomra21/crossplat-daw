import type { ExternalProcessor } from '@daw-browser/external-plugins'
import {
  nativeVst3InsertionPreflightRequestSchema,
  type NativeVst3InsertionPreflightRequest,
  type NativeVst3InsertionPreflightResult,
  type OpaquePluginStateMetadata,
} from '@daw-browser/plugin-host-protocol'
import type { Track } from '@daw-browser/timeline-core/types'

import { localVstStateArtifactLocation } from '~/lib/external-plugin-artifacts'
import { listLocalExternalProcessors, readLocalExternalProcessorState } from '~/lib/external-plugins'
import type { ExternalDeviceSnapshot } from './types'

const toBase64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))

// The VST3 plug-ins of the tracks being copied, as the project stores them with the state they hold now, by track. Throws the reason when
// the copy must not be made: a plug-in whose state cannot be saved or read, or one the native host refuses to start.
export const readTrackExternalDevices = async (input: {
  projectId: string
  trackIds: ReadonlySet<Track['id']>
  // Without the desktop host a VST3 cannot be started, so a track that holds one is not copied.
  preflight: ((request: NativeVst3InsertionPreflightRequest) => Promise<NativeVst3InsertionPreflightResult>) | undefined
  // Saves the live state of these plug-ins into the project, and throws when it cannot.
  captureState: (instanceIds: readonly string[]) => Promise<void>
  isEditorOpen: (instanceId: string) => boolean
}): Promise<ReadonlyMap<Track['id'], ExternalDeviceSnapshot[]>> => {
  const listed = (await listLocalExternalProcessors(input.projectId)).filter((processor) => input.trackIds.has(processor.targetId))
  const devices = new Map<Track['id'], ExternalDeviceSnapshot[]>()

  if (listed.length === 0) return devices

  if (!input.preflight) throw new Error('A track with a VST3 plug-in can only be duplicated in the desktop app.')

  const open = listed.find((processor) => input.isEditorOpen(processor.instanceId))

  if (open) throw new Error(`Close the editor of ${open.manifest.identity.name} to duplicate this track.`)

  await input.captureState(listed.filter((processor) => processor.manifest.supportsState).map((processor) => processor.instanceId))
    .catch((error) => { throw new Error(error instanceof Error ? error.message : "A plug-in's state could not be saved.") })

  // The capture rewrote the rows, so the snapshots are taken from what is stored now.
  const processors = (await listLocalExternalProcessors(input.projectId)).filter((processor) => input.trackIds.has(processor.targetId))
  const checked = new Set<string>()

  for (const processor of processors) {
    const reference = processor.launchReference
    const key = reference ? `${reference.classId}:${reference.bundleFingerprint}:${reference.binaryFingerprint}` : ''

    if (!reference) throw new Error(`${processor.manifest.identity.name} has no native catalog reference.`)

    if (!checked.has(key)) {
      const { state: _state, stateHash: _stateHash, ...catalogReference } = reference
      const request = nativeVst3InsertionPreflightRequestSchema.safeParse({ instanceId: crypto.randomUUID(), reference: catalogReference })

      if (!request.success) throw new Error(`${processor.manifest.identity.name} has a stale native catalog reference. Rescan the plug-ins.`)
      const result = await input.preflight(request.data)

      if (!result.ok) throw new Error(`${processor.manifest.identity.name}: ${result.message}`)
      checked.add(key)
    }

    const saved = await readLocalExternalProcessorState(input.projectId, processor)
    const snapshot: ExternalDeviceSnapshot = saved ? { processor, state: toBase64(saved.bytes) } : { processor }

    devices.set(processor.targetId, [...devices.get(processor.targetId) ?? [], snapshot].sort((left, right) => left.processor.index - right.processor.index))
  }

  return devices
}

// A plug-in's state artifact is shared by nothing: the copy gets its own artifact, so deleting either plug-in keeps the other's state,
// and saving one never rewrites the other's bytes.
export const duplicateExternalDevice = (snapshot: ExternalDeviceSnapshot, instanceId: string): ExternalDeviceSnapshot => {
  const { processor } = snapshot
  const source = processor.state ?? processor.launchReference?.state
  const artifactId = crypto.randomUUID()

  const state: OpaquePluginStateMetadata | undefined = source && { ...source, artifactId, location: localVstStateArtifactLocation(artifactId) }

  // The stored row is JSON, which has no undefined values: a key the original lacks stays absent.
  const copy: ExternalProcessor = {
    ...processor,
    instanceId,
    ...(processor.state && state && { state }),
    ...(processor.launchReference && { launchReference: { ...processor.launchReference, ...(processor.launchReference.state && state && { state }) } }),
    updatedAt: Date.now(),
  }

  return snapshot.state === undefined ? { processor: copy } : { processor: copy, state: snapshot.state }
}
