import { sha256 } from '@noble/hashes/sha2.js'
import {
  type JsonValue,
  type MidiClip,
  normalizeLegacyMidiClip,
} from '@daw-browser/shared'
import {
  controlLimitsV1,
} from './versions'
import {
  controlApprovalRequestSchemaV1,
  controlCommitRequestSchemaV1,
  controlPreviewRequestSchemaV1,
  controlHistoryQuerySchemaV1,
  controlRecoveriesQuerySchemaV1,
  canonicalControlSnapshotQuerySchema,
  controlSnapshotQuerySchemaV1,
  type ControlApprovalRequestV1,
  type ControlCommitRequestV1,
  type ControlPreviewRequestV1,
  type CanonicalControlSnapshotQuery,
} from './actions'
import type { ProjectSnapshotV2 } from './snapshots'
import type { RecoveryOwnershipV1 } from './recovery'

const canonicalArray = (values: readonly JsonValue[]) => `[${Array.from(values, (entry) => {
  if (entry === undefined) throw new Error('Canonical JSON does not support undefined array entries.')

  return canonicalJson(entry)
}).join(',')}]`

const canonicalObject = <Value>(value: Value) => {
  const prototype = Object.getPrototypeOf(value)

  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error('Canonical JSON only supports plain JSON objects.')
  }

  const texts = new Map<string, string>()

  for (const [key, entry] of Object.entries(Object(value))) {
    // Stored hashes were taken without a `__proto__` key: the schema that read the value first dropped it.
    if (entry !== undefined && key !== '__proto__') texts.set(key, `${JSON.stringify(key)}:${canonicalJson(entry)}`)
  }

  return `{${Array.from(texts.keys()).sort().map((key) => texts.get(key)).join(',')}}`
}

/** Sorted keys, no whitespace, absent entries left out. One pass, because whole projects are written this way. */
export const canonicalJson = <Value>(value: Value): string => {
  if (Array.isArray(value)) return canonicalArray(value)
  const tag = Object.prototype.toString.call(value)

  if (tag === '[object Object]') return canonicalObject(value)

  if (tag === '[object String]' || tag === '[object Boolean]' || tag === '[object Null]' || (tag === '[object Number]' && Number.isFinite(value))) {
    return JSON.stringify(value)
  }

  throw new Error('Canonical JSON only supports JSON values.')
}

const sha256Hex = (value: string) => (
  Array.from(sha256(new TextEncoder().encode(value)), (byte) => byte.toString(16).padStart(2, '0')).join('')
)

export const hashCanonicalJsonSyncV1 = (value: JsonValue) => sha256Hex(canonicalJson(value))

/** Identifies the MIDI a clip plays, so a consolidate planned against it can tell the clip changed. */
export const hashMidiClipSyncV1 = (midi: MidiClip) => hashCanonicalJsonSyncV1(JSON.parse(JSON.stringify(normalizeLegacyMidiClip(midi))))

const timelineRangeRecoveryClipSemanticValueV2 = (clip: ProjectSnapshotV2['clips'][number]) => {
  const { id: _id, ...semantic } = clip

  return semantic
}

export const timelineRangeRecoveryClipDigestV2 = (clip: ProjectSnapshotV2['clips'][number]) => (
  hashCanonicalJsonSyncV1(JSON.parse(JSON.stringify(timelineRangeRecoveryClipSemanticValueV2(clip))))
)

export const timelineRangeRecoveryOwnershipDigestV2 = (ownership: RecoveryOwnershipV1) => (
  hashCanonicalJsonSyncV1(JSON.parse(JSON.stringify(ownership)))
)

export const timelineRangeRecoveryAutomationDigestV2 = (
  automation: ProjectSnapshotV2['automation'][number],
) => hashCanonicalJsonSyncV1(JSON.parse(JSON.stringify(automation)))

export const hashRecoveryPayloadSyncV1 = (payload: string) => sha256Hex(payload)
export const hashRecoveryPayloadV1 = async (payload: string) => hashRecoveryPayloadSyncV1(payload)

export const assertControlSerializedBodyV1 = <Value>(value: Value): Value => {
  const serialized = canonicalJson(value)

  if (new TextEncoder().encode(serialized).byteLength > controlLimitsV1.maxSerializedBodyBytes) {
    throw new Error('Control body exceeds the serialized body limit.')
  }

  return value
}

export const parseControlCommitRequestV1 = <Input>(input: Input): ControlCommitRequestV1 => {
  const parsed = controlCommitRequestSchemaV1.parse(assertControlSerializedBodyV1(input))
  assertControlSerializedBodyV1(parsed)

  return parsed
}

export const parseControlPreviewRequestV1 = <Input>(input: Input): ControlPreviewRequestV1 => {
  const parsed = controlPreviewRequestSchemaV1.parse(assertControlSerializedBodyV1(input))
  assertControlSerializedBodyV1(parsed)

  return parsed
}

export const parseControlApprovalRequestV1 = <Input>(input: Input): ControlApprovalRequestV1 => {
  const parsed = controlApprovalRequestSchemaV1.parse(assertControlSerializedBodyV1(input))
  assertControlSerializedBodyV1(parsed)

  return parsed
}

export const parseControlSnapshotQueryV1 = <Input>(input: Input) => (
  controlSnapshotQuerySchemaV1.parse(input)
)

export const parseControlHistoryQueryV1 = <Input>(input: Input) => (
  controlHistoryQuerySchemaV1.parse(input)
)

export const parseControlRecoveriesQueryV1 = <Input>(input: Input) => (
  controlRecoveriesQuerySchemaV1.parse(input)
)

export const controlRequestDigestInputV1 = (
  request: ControlCommitRequestV1 | ControlPreviewRequestV1 | ControlApprovalRequestV1,
) => canonicalJson({
  version: request.version,
  projectId: request.projectId,
  expectedRevision: request.expectedRevision,
  actions: request.actions,
})

export const controlRequestDigestSyncV1 = (
  request: ControlCommitRequestV1 | ControlPreviewRequestV1 | ControlApprovalRequestV1,
) => sha256Hex(controlRequestDigestInputV1(request))

export const controlRequestDigestV1 = async (
  request: ControlCommitRequestV1 | ControlPreviewRequestV1 | ControlApprovalRequestV1,
) => controlRequestDigestSyncV1(request)


export const parseCanonicalControlSnapshotQuery = <Input>(input: Input): CanonicalControlSnapshotQuery => (
  canonicalControlSnapshotQuerySchema.parse(input)
)
