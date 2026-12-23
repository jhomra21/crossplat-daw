import { externalProcessorSchema, parseExternalProcessorValue, externalPluginEntityKind } from '@daw-browser/external-plugins'
import type { OpaquePluginStateMetadata } from '@daw-browser/plugin-host-protocol'
import { isJsonObject } from '@daw-browser/shared'
import { localVstStateArtifactLocation } from '~/lib/external-plugin-artifacts'
import { parseExternalPluginJsonValue } from '~/lib/external-plugin-json'
import { readLocalAssetBytes, writeLocalAssetFileUnlocked } from '~/lib/local-assets'
import { withLocalProjectAssetLock } from '~/lib/local-project-asset-lock'
import {
  createProjectId,
  deleteLocalProjectUnlocked,
  exportLocalProjectRows,
  getLocalProject,
  importLocalProjectUnlocked,
  listLocalProjects,
  LOCAL_PROJECT_SCHEMA_VERSION,
  type LocalProjectEntityRow,
  type LocalProjectEntry,
  type LocalProjectStateRow,
  type LocalProjectStoredValue,
} from '~/lib/local-project-db'
import { flushLocalProjectPendingWrites } from '~/lib/local-project-pending-writes'
import { getNextCopyProjectName } from '~/lib/project-naming'
import { z } from 'zod'

type Retarget = (projectId: string) => string

// Rows that name their project by id (automation envelopes) must name the copy, not the original.
const retargetProjectId = (value: LocalProjectStoredValue, source: string, copy: string): LocalProjectStoredValue => {
  const parsed = z.json().safeParse(value)

  return parsed.success && isJsonObject(parsed.data) && parsed.data.projectId === source ? { ...parsed.data, projectId: copy } : value
}

const copiedState = (state: OpaquePluginStateMetadata, artifactIds: ReadonlyMap<string, string>, owner: Retarget): OpaquePluginStateMetadata => {
  const artifactId = artifactIds.get(state.artifactId)

  if (!artifactId) throw new Error(`Native VST state artifact "${state.artifactId}" is missing.`)

  return { ...state, artifactId, location: localVstStateArtifactLocation(artifactId), ownerId: owner(state.ownerId) }
}

// A plug-in's state artifact is shared with nothing outside its project: the copy gets its own artifacts, so saving or deleting a plug-in
// in either project never rewrites or removes the other's bytes. Plug-ins that shared one artifact in the original still share one in the copy.
const copiedProcessorRow = (row: LocalProjectEntityRow, artifactIds: ReadonlyMap<string, string>, owner: Retarget): LocalProjectEntityRow => {
  const parsed = parseExternalProcessorValue(parseExternalPluginJsonValue(row.value))

  if (!parsed.success) throw new Error(`External plugin row "${row.id}" is incompatible or corrupt.`)
  const { state, launchReference } = parsed.data
  const nextState = state && copiedState(state, artifactIds, owner)

  const next = externalProcessorSchema.parse({
    ...parsed.data,
    ...(nextState && { state: nextState }),
    ...(launchReference && {
      launchReference: { ...launchReference, ...(launchReference.state && { state: copiedState(launchReference.state, artifactIds, owner) }) },
    }),
  })

  return { ...row, value: next }
}

/**
 * Saves a copy of a local project as a new, independent local project: every row, the bytes of every audio asset (the stored files are
 * per project and named by asset id, so nothing is shared and deleting either project never removes the other's audio) and the VST3
 * state artifacts. Undo history, cloud links and control history stay behind.
 */
export const duplicateLocalProject = async (sourceId: string): Promise<LocalProjectEntry> => {
  const source = await getLocalProject(sourceId)

  if (!source) throw new Error('The local project does not exist.')
  await flushLocalProjectPendingWrites(sourceId)
  const rows = await exportLocalProjectRows(sourceId)
  const timestamp = Date.now()
  const copyId = createProjectId()
  const owner: Retarget = (projectId) => projectId === sourceId ? copyId : projectId
  const artifactIds = new Map(rows.externalPluginArtifacts.map((artifact) => [artifact.id, crypto.randomUUID()]))

  const project: LocalProjectEntry = {
    id: copyId,
    name: getNextCopyProjectName(await listLocalProjects(), source.name),
    schemaVersion: LOCAL_PROJECT_SCHEMA_VERSION,
    mode: 'local-only',
    storageKind: 'opfs',
    createdAt: timestamp,
    updatedAt: timestamp,
    lastOpenedAt: timestamp,
  }

  const entities = rows.entities.map((row) => row.kind === externalPluginEntityKind
    ? copiedProcessorRow(row, artifactIds, owner)
    : { ...row, value: retargetProjectId(row.value, sourceId, copyId) })

  const projectState: LocalProjectStateRow[] = rows.projectState.map((row) => ({ ...row, value: retargetProjectId(row.value, sourceId, copyId) }))

  const externalPluginArtifacts = rows.externalPluginArtifacts.map((artifact) => {
    const id = artifactIds.get(artifact.id) ?? artifact.id

    return { ...artifact, id, ownerId: owner(artifact.ownerId), location: localVstStateArtifactLocation(id), updatedAt: timestamp }
  })

  try {
    await withLocalProjectAssetLock(copyId, async () => {
      for (const asset of rows.assets) {
        if (asset.missing) continue
        const bytes = await readLocalAssetBytes(sourceId, asset.id)

        if (bytes.status !== 'ready') throw new Error(`Audio "${asset.name}" is not readable.`)
        await writeLocalAssetFileUnlocked(copyId, asset.storagePath, bytes.file)
      }

      await importLocalProjectUnlocked(project, { entities, assets: rows.assets, projectState, syncState: [], externalPluginArtifacts })
    })
  } catch (error) {
    await withLocalProjectAssetLock(copyId, () => deleteLocalProjectUnlocked(copyId))
    throw error
  }

  return project
}
