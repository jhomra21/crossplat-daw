import { normalizeLocalAutomationEnvelopes } from "~/lib/local-automation"
import { createStoredRowsReader } from "~/lib/reuse-equal"
import { readStoredLocalEffects, type LocalEffectRow } from "~/lib/local-effects"
import { openLocalProjectDb, type LocalProjectEntityRow } from "~/lib/local-project-db"
import { AUTOMATION_ROW_KIND, EFFECT_ROW_KIND } from "~/lib/local-project-rows"
import { effectParamsByInstanceId, type JsonValue } from "@daw-browser/shared"
import { DEFAULT_BPM } from "@daw-browser/timeline-core/project-defaults"
import { z } from "zod"

type LocalExportRenderRowsSnapshot = {
  effects: LocalEffectRow<JsonValue>[]
  automationEnvelopes: ReturnType<typeof normalizeLocalAutomationEnvelopes>
  bpm: number
}

// A lane is migrated with the params of the effect it moves, so both kinds of rows decide what it reads as.
const readStoredAutomation = createStoredRowsReader(({ lanes, effects }: { lanes: LocalProjectEntityRow["value"][]; effects: LocalEffectRow<JsonValue>[] }) => (
  normalizeLocalAutomationEnvelopes(lanes, effectParamsByInstanceId(effects))
))

export const captureLocalExportRenderRowsSnapshot = async (
  projectId: string,
): Promise<LocalExportRenderRowsSnapshot> => {
  const db = await openLocalProjectDb(projectId)
  const tx = db.transaction(["entities", "projectState"], "readonly")
  const index = tx.objectStore("entities").index("by-kind")

  const [effectRows, automationRows, bpmRow] = await Promise.all([
    index.getAll(EFFECT_ROW_KIND),
    index.getAll(AUTOMATION_ROW_KIND),
    tx.objectStore("projectState").get("bpm"),
  ])

  await tx.done
  const storedBpm = z.number().finite().safeParse(bpmRow?.value)
  const bpm = storedBpm.success ? storedBpm.data : DEFAULT_BPM

  const effects = readStoredLocalEffects(projectId, effectRows)

  return {
    effects,
    automationEnvelopes: readStoredAutomation(projectId, { lanes: automationRows.map((row) => row.value), effects }),
    bpm,
  }
}
