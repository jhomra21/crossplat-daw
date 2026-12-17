import 'fake-indexeddb/auto'
import { expect, test } from 'bun:test'
import type { Track } from '@daw-browser/timeline-core/types'
import { convexApi, convexClient } from '~/lib/convex'
import { createLocalProject } from '~/lib/local-project-db'
import { createProjectControlClient } from '~/lib/project-control-client'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { unusedHistoryActions } from '~/test-support/unused-history-actions'
import { buildControlRangeDeleteHistoryEntry } from './builders'
import { execRedo, type Deps } from './exec'

const track: Track = {
  id: 'instrument', historyRef: 'instrument', name: 'Instrument', volume: 0.8, clips: [], muted: false, soloed: false,
  kind: 'instrument', channelRole: 'track', sends: [],
}

type Previewed = { kind: string; startSec: number; endSec: number; toStartSec?: number }

const setup = async (moveToStartSec: number | undefined) => {
  const project = await createLocalProject(`Range move entry ${crypto.randomUUID()}`)
  const repository = createLocalTimelineRepository(project.id)
  await repository.createTrack({ id: track.id, kind: 'instrument' })
  await repository.createClip({ id: 'midi', trackId: track.id, startSec: 0, duration: 20, midi: { wave: 'sine', notes: [] } })
  const control = createProjectControlClient({ projectId: project.id, convexClient, convexApi })
  const previewed: Previewed[] = []

  const spied: typeof control = {
    ...control,
    previewV1: (request) => {
      for (const action of request.actions) {
        if (action.kind === 'timeline.range.delete') previewed.push({ kind: action.kind, startSec: action.startSec, endSec: action.endSec })

        if (action.kind === 'timeline.range.move') previewed.push({ kind: action.kind, startSec: action.startSec, endSec: action.endSec, toStartSec: action.toStartSec })
      }

      return control.previewV1(request)
    },
  }

  const deps: Deps = {
    convexClient, convexApi, getTracks: () => [track], getHistoryEntries: () => [], projectId: project.id, userId: 'user',
    persistLocalMix: () => undefined, grantTrackWrite: () => undefined, grantClipWrite: () => undefined,
    controlClient: spied, actions: { ...unusedHistoryActions, refreshLocalTimeline: async () => undefined }, getBpm: () => 90,
  }

  const entry = {
    ...buildControlRangeDeleteHistoryEntry({
      projectId: project.id, tracks: [track], trackIds: [track.id], startSec: 4, endSec: 8, moveToStartSec, recoveryId: 'recovery-old',
    }),
    basisTempoBpm: 120,
  }

  return { deps, entry, previewed, repository }
}

test('redoing a move entry issues timeline.range.move to the destination it recorded', async () => {
  const { deps, entry, previewed, repository } = await setup(12)
  await execRedo({ ...entry, basisTempoBpm: undefined }, { ...deps, getBpm: undefined })

  expect(previewed).toEqual([{ kind: 'timeline.range.move', startSec: 4, endSec: 8, toStartSec: 12 }])
  const clips = (await repository.loadSnapshot()).clips.map((clip) => [clip.startSec, clip.duration]).sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0))
  expect(clips).toEqual([[0, 4], [8, 4], [12, 4], [16, 4]])
})

test('redoing an entry with no destination still issues timeline.range.delete', async () => {
  const { deps, entry, previewed } = await setup(undefined)
  await execRedo({ ...entry, basisTempoBpm: undefined }, { ...deps, getBpm: undefined })

  expect(previewed).toEqual([{ kind: 'timeline.range.delete', startSec: 4, endSec: 8 }])
})

// The range and its destination were chosen at 120 BPM and the project then went to 90: redo moves the same beats.
test('redoing a move after a tempo change retimes the destination with the range', async () => {
  const { deps, entry, previewed } = await setup(12)
  await execRedo(entry, deps)

  expect(previewed).toHaveLength(1)
  expect(previewed[0]?.kind).toBe('timeline.range.move')
  expect(previewed[0]?.startSec).toBeCloseTo(4 * 120 / 90, 9)
  expect(previewed[0]?.endSec).toBeCloseTo(8 * 120 / 90, 9)
  expect(previewed[0]?.toStartSec).toBeCloseTo(12 * 120 / 90, 9)
  expect(entry.data.moveToStartSec).toBeCloseTo(12 * 120 / 90, 9)
})
