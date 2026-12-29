// What a local project has stored, for tests that compare it before and after a step, and as undo and redo leave it.
import { expect } from 'bun:test'
import type { Track } from '@daw-browser/timeline-core/types'

import { listLocalEffects } from '~/lib/local-effects'
import { createLocalTimelineRepository } from '~/lib/timeline-repository/local-timeline-repository'
import { toLocalTimelineClip, toLocalTimelineTrack } from '~/lib/timeline-repository/track-row-adapter'

export const storedProject = async (projectId: string) => {
  const { tracks, clips } = await createLocalTimelineRepository(projectId).loadSnapshot()
  const devices = await listLocalEffects(projectId)

  // A replay writes the defaults of optional fields out; reading them absent means the same.
  const defaults = { pan: 0, collapsed: false, leftPadSec: 0, bufferOffsetSec: 0, midiOffsetBeats: 0 }

  const withDefaults = <Row extends { createdAt: number; updatedAt: number; controlColorExplicit?: boolean }>(
    { createdAt: _created, updatedAt: _updated, controlColorExplicit: _explicit, ...row }: Row,
  ) => {
    const known = JSON.parse(JSON.stringify(row))

    return { ...row, ...defaults, ...known }
  }

  return {
    tracks: tracks.map(withDefaults),
    clips: clips.map(withDefaults),
    devices: devices
      // The instrument and the arpeggiator have fixed places; only the effects are ordered.
      .map(({ updatedAt: _updated, index, ...device }) => ({ ...device, index: device.instanceId ? index ?? 0 : undefined }))
      .toSorted((left, right) => left.id.localeCompare(right.id)),
  }
}

// The tracks as the timeline shows them.
export const visibleTracks = async (projectId: string): Promise<Track[]> => {
  const { tracks, clips } = await createLocalTimelineRepository(projectId).loadSnapshot()

  return tracks.map((track) => ({ ...toLocalTimelineTrack(track), clips: clips.filter((clip) => clip.trackId === track.id).map(toLocalTimelineClip) }))
}

type StoredProject = Awaited<ReturnType<typeof storedProject>>

type SteppedWorld = {
  history: { canUndo: () => boolean; canRedo: () => boolean }
  undo: () => Promise<void>
  redo: () => Promise<void>
  stored: () => Promise<StoredProject>
}

// Undo to the start and redo to the end, a stored state per step: `states` are the ones between them, oldest first.
export const expectSteps = async (world: SteppedWorld, states: StoredProject[]) => {
  for (const state of states.slice(0, -1).toReversed()) {
    expect(world.history.canUndo()).toBe(true)
    await world.undo()
    expect(await world.stored()).toEqual(state)
  }

  expect(world.history.canUndo()).toBe(false)

  for (const state of states.slice(1)) {
    await world.redo()
    expect(await world.stored()).toEqual(state)
  }

  expect(world.history.canRedo()).toBe(false)
}
