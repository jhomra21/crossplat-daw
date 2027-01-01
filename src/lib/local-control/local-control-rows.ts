import { hashRecoveryPayloadSyncV1, parseStoredRecoveryPayload, type RecoveryPayload } from '@daw-browser/control'
import { z } from 'zod'
import type { LocalControlRecoveryRow, LocalExternalProcessorRecoveryBundle } from '~/lib/local-project-db'
import {
  hashLocalExternalProcessorRecoveryBundles,
  localExternalRecoveryUsage,
  validateLocalExternalProcessorRecoveryBundles,
} from './local-control-recovery'

const localControlRecoveryRowSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  projectId: z.string(),
  expiresAt: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  actorSubject: z.string(),
  sourceActionIndex: z.number().int().nonnegative(),
  sourceCommitId: z.string().optional(),
  kind: z.string(),
  payload: z.string(),
  payloadHash: z.string().regex(/^[0-9a-f]{64}$/u),
  externalProcessors: z.custom<LocalExternalProcessorRecoveryBundle[]>().optional(),
  externalProcessorsHash: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  localSampleUrls: z.record(z.string(), z.string()).optional(),
  consumedAt: z.number().int().nonnegative().optional(),
}).passthrough()

type ParsedRecoveryRow = LocalControlRecoveryRow & { recovery: RecoveryPayload }

// One commit asks for the same rows up to six times, and each parse hashes the whole payload. The rows are read anew by
// every transaction and not changed after that, so an entry lives as long as its transaction.
const parsedRows = new WeakMap<object, ParsedRecoveryRow | false>()

export const parseLocalControlRecoveryRow = (value: LocalControlRecoveryRow): ParsedRecoveryRow | undefined => {
  const known = parsedRows.get(value)

  if (known !== undefined) return known || undefined
  const parsed = readRecoveryRow(value)
  parsedRows.set(value, parsed ?? false)

  return parsed
}

const readRecoveryRow = (value: LocalControlRecoveryRow): ParsedRecoveryRow | undefined => {
  try {
    const row = localControlRecoveryRowSchema.parse(value)

    if (hashRecoveryPayloadSyncV1(row.payload) !== row.payloadHash) return undefined

    const externalProcessors = row.externalProcessors === undefined
      ? undefined
      : validateLocalExternalProcessorRecoveryBundles(row.externalProcessors)

    if (externalProcessors !== undefined) localExternalRecoveryUsage(externalProcessors)

    if (
      externalProcessors !== undefined
      && (
        row.externalProcessorsHash === undefined
        || hashLocalExternalProcessorRecoveryBundles(externalProcessors) !== row.externalProcessorsHash
      )
    ) return undefined
    const recovery = parseStoredRecoveryPayload(row.payload)

    return recovery.kind === row.kind
      ? {
          id: row.id,
          version: 1,
          projectId: row.projectId,
          expiresAt: row.expiresAt,
          createdAt: row.createdAt,
          actorSubject: row.actorSubject,
          sourceActionIndex: row.sourceActionIndex,
          sourceCommitId: row.sourceCommitId,
          kind: row.kind,
          payload: row.payload,
          payloadHash: row.payloadHash,
          externalProcessors,
          externalProcessorsHash: row.externalProcessorsHash,
          localSampleUrls: row.localSampleUrls,
          consumedAt: row.consumedAt,
          recovery,
        }
      : undefined
  } catch {
    return undefined
  }
}