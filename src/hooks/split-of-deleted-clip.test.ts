import 'fake-indexeddb/auto'
import { expect, test } from 'bun:test'
import { createRoot, flush } from 'solid-js'
import { useTimelineClipActions } from '~/hooks/useTimelineClipActions'
import { useTimelineSelectionState } from '~/hooks/useTimelineSelectionState'
import { convexApi, convexClient } from '~/lib/convex'
import { createLocalProject } from '~/lib/local-project-db'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { installPortableExportBrowserEnvironment } from '~/test-support/portable-export-browser-environment'

const noop = () => undefined

test('a split that overlaps the delete of its clip is refused to the user and leaves no half behind', async () => {
  const restoreEnvironment = await installPortableExportBrowserEnvironment()
  const project = await createLocalProject('Split of a deleted clip')
  const repository = createLocalTimelineRepository(project.id)
  const track = await repository.createTrack({ index: 0, kind: 'instrument' })
  const clip = await repository.createClip({ trackId: track.id, startSec: 0, duration: 4, midi: { wave: 'sine', notes: [] } })
  const tracks = [{ ...track, clips: [{ ...clip, buffer: null }] }]
  const notices: string[] = []

  const app = createRoot((dispose) => {
    const selection = useTimelineSelectionState({ projectId: () => project.id, tracks: () => tracks })

    const actions = useTimelineClipActions({
      tracks: () => tracks,
      displayTrackIds: () => [track.id],
      insertLocalClip: noop,
      removeLocalClips: noop,
      commitClipTiming: noop,
      commitClipAudioWarp: noop,
      removeLocalTrack: noop,
      canWriteClip: () => true,
      canWriteTrack: () => true,
      selection,
      setPendingDeleteTrackId: noop,
      setConfirmOpen: noop,
      projectId: () => project.id,
      userId: () => 'local',
      convexClient,
      convexApi,
      audioBufferCache: {
        getBuffer: () => undefined, hasMedia: () => false, getMediaStatus: () => undefined, preload: async () => undefined,
        writer: { storeBuffer: noop, storeBuffers: noop, removeBuffer: noop },
      },
      bpm: () => 120,
      timeSignature: () => ({ numerator: 4, denominator: 4 }),
      playheadSec: () => 0,
      gridEnabled: () => false,
      gridDenominator: () => 4,
      historyPush: noop,
      trackEdit: (edit) => edit,
      automationEnvelopes: () => [],
      sidechainRoutes: () => [],
      applyAutomationEnvelope: noop,
      refreshLocalTimeline: async () => undefined,
      notify: (title, message) => { notices.push(`${title}: ${message}`) },
    })

    return { actions, selection, dispose }
  })

  // The new project's selection reset has to run before the test selects anything.
  flush()
  app.selection.selectClipGroup({ trackId: track.id, clipIds: [clip.id] })
  app.selection.setInsertMarker({ sec: 2, trackIds: [track.id] })
  flush()

  // Both start before either has saved, as Delete and then Cmd+E pressed in quick succession do.
  await Promise.all([app.actions.deleteSelectedClips(), app.actions.splitTimelineSelection()])

  expect(notices).toEqual(['Split refused: The clip to split no longer exists.'])
  expect((await repository.loadSnapshot()).clips).toEqual([])
  app.dispose()
  restoreEnvironment()
})
