import type { Accessor } from 'solid-js'

import type { AudioEngine } from '@daw-browser/audio-engine/audio-engine'
import type { ClipBuffers } from '~/lib/clip-buffer-cache'
import { frozenEditRefusalMessages } from '@daw-browser/control-core'
import { canTrackReceiveAudioClip, getTrackChannelRole } from '@daw-browser/timeline-core/track-routing'
import type { OptimisticGrantScope } from '~/lib/optimistic-grant-scope'
import { parseSampleDragData, SAMPLE_DRAG_DATA_TYPE, type SampleDragReference } from '~/lib/sample-drag-data'
import { clientYToTimelineTrackY, calcNonOverlapStart, quantizeSecToGrid, calcNonOverlapStartGridAligned } from '~/lib/timeline-utils'
import { trackIndexAtY, type TimelineTrackLayoutRow } from '~/lib/timeline-track-layout'
import { createAudioImportTransaction } from '~/lib/timeline-audio-import'
import { rollBackCreatedTracks, tracksWithCreated, type RemoveCreatedTrack } from '~/lib/timeline-track-creation-rollback'
import { audioImportExtensions, readAudioFileMetadata } from '~/lib/media/audio-file-metadata'
import { resolveDefaultSampleReference } from '~/lib/default-sample-cache'
import { isAbortError } from '~/lib/dom-errors'
import type { Clip, TimeSignature, Track, TrackChannelRole, TrackKind } from '@daw-browser/timeline-core/types'

import type { TimelineSelectionController } from '~/lib/timeline-selection'
import type { UploadToR2 } from '~/lib/clip-media-types'
import { createSerialQueue } from '~/lib/serial-queue'
import { isMidiFile, midiImportExtensions } from '~/lib/midi/parse-midi-file'
import { createMidiFileImport } from './create-import-midi-file'
import type { ImportFileOutcome, ImportProjectBinding, ImportSummary } from '~/lib/import-summary'
import { tracked } from '~/hooks/useTimelineHistory'
import type { BeginStep, HistoryStep, TrackEdit } from '~/lib/undo/types'

export type InsertSampleInput = SampleDragReference

type CreateTimelineTrack = (
  options?: { kind?: TrackKind; channelRole?: TrackChannelRole; index?: number },
  behavior?: { pushHistory?: boolean; select?: boolean },
) => Promise<Track | null>

export type TimelineClipImportOptions = {
  audioEngine: AudioEngine
  tracks: Accessor<Track[]>
  trackLayout: Accessor<TimelineTrackLayoutRow[]>
  insertLocalClip: (trackId: Track['id'], clip: Clip) => void
  removeLocalClips: (clipIds: Iterable<string>) => void
  selection: TimelineSelectionController
  playheadSec: Accessor<number>
  projectId: Accessor<string | undefined>
  mountedProjectGeneration: Accessor<number>
  userId: Accessor<string | undefined>
  clipBuffers: ClipBuffers & { uploadToR2: UploadToR2 }
  getScrollElement: () => HTMLDivElement | undefined
  getFileInput: () => Pick<HTMLInputElement, 'click'> | undefined
  bpm: Accessor<number>
  timeSignature: Accessor<TimeSignature>
  gridEnabled: Accessor<boolean>
  gridDenominator: Accessor<number>
  pixelsPerSecond: Accessor<number>
  visibleStartSec?: Accessor<number>
  createTimelineTrack: CreateTimelineTrack
  removeCreatedTrack: RemoveCreatedTrack
  beginStep: BeginStep
  trackEdit: TrackEdit
  grantClipWrite?: (clipId: string, scope?: OptimisticGrantScope | null) => void
  onLocalSaveFailed?: (projectId: string, message: string) => void
  notify: (title: string, message: string) => void
  onDecodedClipCreated?: (clip: Clip<AudioBuffer>) => void
}

type TimelineClipImportHandlers = {
  handleDrop: (event: DragEvent) => Promise<void>
  handleFileInput: (input: FileInput) => Promise<void>
  cancelFileInput: () => void
  importFiles: (files: readonly File[], signal?: AbortSignal, binding?: ImportProjectBinding) => Promise<ImportSummary>
  handleAddAudio: () => Promise<void>
  handleInsertSample: (input: InsertSampleInput) => Promise<void>
}

type TargetAudioTrack = {
  track: Track
  autoCreated: boolean
}

type FileInput = { files: ArrayLike<File> | null; value: string }

export function useTimelineClipImport(options: TimelineClipImportOptions): TimelineClipImportHandlers {
  const {
    tracks,
    trackLayout,
    insertLocalClip,
    removeLocalClips,
    selection,
    playheadSec,
    projectId,
    userId,
    clipBuffers,
    getScrollElement,
    getFileInput,
    bpm,
    gridEnabled,
    gridDenominator,
    grantClipWrite,
    notify,
  } = options

  const requireAudioTrack = (track: Track | undefined, message = '[Import] Cannot insert audio into this track') => {
    // Nothing is frozen for imported audio to play, so a frozen track takes none.
    if (track?.freeze) {
      notify('Import refused', frozenEditRefusalMessages['windowless-clip'])

      return null
    }

    if (!track || !canTrackReceiveAudioClip(track)) {
      console.warn(message)

      return null
    }

    return track
  }

  const isActiveProjectTrack = (rid: string, trackId: Track['id']) =>
    projectId() === rid && tracks().some((entry) => entry.id === trackId)

  const assertCurrentImport = (binding: ImportProjectBinding, signal?: AbortSignal) => {
    signal?.throwIfAborted()

    if (!isCurrentImport(binding)) throw new DOMException('The audio import was canceled.', 'AbortError')
  }

  const isCurrentImport = (binding: ImportProjectBinding) => projectId() === binding.projectId
    && options.mountedProjectGeneration() === binding.mountedProjectGeneration

  // Resolves no track, and takes back the one it made, when the import was canceled or its project closed meanwhile.
  const createAudioTrack = async (binding: ImportProjectBinding, step: HistoryStep, signal?: AbortSignal) => {
    const before = tracks()
    const track = await options.createTimelineTrack({}, { pushHistory: false, select: true })

    if (!track || (isCurrentImport(binding) && !signal?.aborted)) return track
    await rollBackCreatedTracks({
      projectId: binding.projectId, created: [track], tracks: tracksWithCreated(before, track), step, removeCreatedTrack: options.removeCreatedTrack,
    })

    return null
  }

  const ensureTargetAudioTrack = async (
    createTrack: () => Promise<Track | null>,
    trackId?: Track['id'],
    message?: string,
    selectedId = selection.selectedTrackId(),
  ): Promise<TargetAudioTrack | null> => {
    if (trackId) {
      const track = requireAudioTrack(tracks().find((track) => track.id === trackId), message)

      return track ? { track, autoCreated: false } : null
    }

    if (selectedId) {
      const track = tracks().find((item) => item.id === selectedId)

      if (track && (getTrackChannelRole(track) !== 'track' || !canTrackReceiveAudioClip(track) || track.freeze)) {
        const created = await createTrack()

        return created ? { track: created, autoCreated: true } : null
      }

      const selectedTrack = requireAudioTrack(track, message ?? '[Import] Cannot add audio to this track')

      return selectedTrack ? { track: selectedTrack, autoCreated: false } : null
    }

    const created = await createTrack()

    return created ? { track: created, autoCreated: true } : null
  }

  const resolveClipStartSec = (track: Pick<Track, 'clips'>, desiredStart: number, duration: number) => {
    const startSec = gridEnabled()
      ? quantizeSecToGrid(Math.max(0, desiredStart), bpm(), gridDenominator(), 'round')
      : Math.max(0, desiredStart)

    return gridEnabled()
      ? calcNonOverlapStartGridAligned(track.clips, null, startSec, duration, bpm(), gridDenominator())
      : calcNonOverlapStart(track.clips, null, startSec, duration)
  }

  const resolveDropTargetTrack = async (
    clientY: number,
    binding: ImportProjectBinding,
    step: HistoryStep,
  ): Promise<TargetAudioTrack | null> => {
    assertCurrentImport(binding)
    const scroll = getScrollElement()

    if (!scroll) return null

    const y = clientYToTimelineTrackY(clientY, scroll)
    const laneIdx = trackIndexAtY(trackLayout(), y)
    const snapshot = tracks()
    const row = laneIdx >= 0 ? trackLayout()[laneIdx] : undefined

    if (snapshot.length === 0 || !row) {
      const created = await createAudioTrack(binding, step)

      return created ? { track: created, autoCreated: true } : null
    }

    const track = requireAudioTrack(snapshot.find((entry) => entry.id === row.trackId))

    return track ? { track, autoCreated: false } : null
  }

  const resolveDropPlacement = async (
    clientX: number,
    clientY: number,
    duration: number,
    binding: ImportProjectBinding,
    step: HistoryStep,
  ) => {
    const scroll = getScrollElement()

    if (!scroll) return null
    const targetTrack = await resolveDropTargetTrack(clientY, binding, step)

    if (!targetTrack) return null

    return {
      track: targetTrack.track,
      autoCreatedTrack: targetTrack.autoCreated ? targetTrack.track : undefined,
      startSec: resolveClipStartSec(
        targetTrack.track,
        (options.visibleStartSec?.() ?? 0)
          + (clientX - scroll.getBoundingClientRect().left) / options.pixelsPerSecond(),
        duration,
      ),
    }
  }

  const applySelectionAfterCreate = (trackId: Track['id'], clipId: string) => {
    selection.selectPrimaryClip({ trackId, clipId })
  }

  const audioImportTransaction = createAudioImportTransaction({
    project: {
      projectId,
      userId,
      bpm,
      tracks,
      isActiveProjectTrack,
    },
    clips: {
      buffers: clipBuffers,
      insertLocalClip,
      removeLocalClips,
      selectClip: applySelectionAfterCreate,
      grantClipWrite,
      onClipCreated: options.onDecodedClipCreated,
    },
    cloud: {
      uploadToR2: clipBuffers.uploadToR2,
    },
    removeCreatedTrack: options.removeCreatedTrack,
    onLocalSaveFailed: options.onLocalSaveFailed,
  })

  const importMidiFile = createMidiFileImport({ options, assertCurrentImport, resolveClipStartSec })

  const handleFilesInternal = async (
    file: File,
    step: HistoryStep,
    trackId?: Track['id'],
    desiredStart?: number,
    autoCreatedTrack?: Track,
    signal?: AbortSignal,
    binding?: ImportProjectBinding,
    dropPlacement?: {
      source: Awaited<ReturnType<typeof readAudioFileMetadata>>
      startSec: number
      reportFailure: (message: string) => void
    },
  ): Promise<ImportFileOutcome> => {
    const importBinding = binding ?? {
      projectId: projectId() ?? '',
      mountedProjectGeneration: options.mountedProjectGeneration(),
    }

    assertCurrentImport(importBinding, signal)
    signal?.throwIfAborted()
    let source: Awaited<ReturnType<typeof readAudioFileMetadata>>

    try {
      source = dropPlacement?.source ?? await readAudioFileMetadata(file, signal)
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error
      const message = error instanceof Error ? error.message : 'Audio file could not be read.'
      const reportFailure = dropPlacement?.reportFailure ?? ((failure: string) => notify('Audio import failed', failure))
      reportFailure(`${file.name}: ${message}`)

      return { fileName: file.name, status: 'failed', message }
    }

    assertCurrentImport(importBinding, signal)
    const target = await ensureTargetAudioTrack(() => createAudioTrack(importBinding, step, signal), trackId, 'The requested track cannot receive audio clips.')
    assertCurrentImport(importBinding, signal)

    if (!target) {
      const message = trackId
        ? 'The requested track cannot receive audio clips.'
        : 'An audio track could not be created for this import.'

      const reportFailure = dropPlacement?.reportFailure ?? ((failure: string) => notify('Audio import failed', failure))
      reportFailure(`${file.name}: ${message}`)

      return {
        fileName: file.name,
        status: 'skipped',
        message,
      }
    }

    const startSec = dropPlacement?.startSec
      ?? resolveClipStartSec(target.track, desiredStart ?? playheadSec(), source.durationSec)

    const result = await audioImportTransaction.createUploadedFileClip({
      step,
      file,
      source,
      track: target.track,
      startSec,
      autoCreatedTrack: autoCreatedTrack ?? (target.autoCreated ? target.track : undefined),
      signal,
      projectId: importBinding.projectId,
      isCurrentProject: () => isCurrentImport(importBinding),
    })

    if (result.status === 'failed' || result.status === 'skipped') {
      const reportFailure = dropPlacement?.reportFailure ?? ((failure: string) => notify('Audio import failed', failure))

      const message = 'message' in result
        ? result.message
        : 'Audio import requires an active project and user.'

      reportFailure(`${file.name}: ${message}`)
    }

    return {
      fileName: file.name,
      status: result.status,
      message: 'message' in result
        ? result.message
        : result.status === 'skipped'
          ? 'Audio import requires an active project and user.'
          : undefined,
      assetId: 'assetId' in result ? result.assetId : undefined,
      clipId: 'clipId' in result ? result.clipId : undefined,
      operationId: 'operationId' in result ? result.operationId : undefined,
    }
  }

  const importFiles = tracked(options.trackEdit, async (
    files: readonly File[],
    signal?: AbortSignal,
    binding?: ImportProjectBinding,
  ): Promise<ImportSummary> => {
    const importBinding = binding ?? {
      projectId: projectId() ?? '',
      mountedProjectGeneration: options.mountedProjectGeneration(),
    }

    assertCurrentImport(importBinding, signal)
    const outcomes: ImportFileOutcome[] = []
    const steps = files.map((file) => ({ file, step: options.beginStep(importBinding.projectId) }))

    for (const { file, step } of steps) {
      if (signal?.aborted) {
        outcomes.push({ fileName: file.name, status: 'canceled' })
        continue
      }

      if (!isCurrentImport(importBinding)) {
        outcomes.push({ fileName: file.name, status: 'canceled' })
        continue
      }

      try {
        if (isMidiFile(file)) {
          outcomes.push(await importMidiFile(file, step, { laneTrackId: selection.selectedTrackId() || undefined, desiredStartSec: playheadSec(), binding: importBinding }))
          continue
        }

        const outcome = await handleFilesInternal(file, step, undefined, undefined, undefined, signal, importBinding)
        outcomes.push(outcome)
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) outcomes.push({ fileName: file.name, status: 'canceled' })
        else {
          const message = error instanceof Error ? error.message : 'Audio could not be imported. Please retry the import.'
          notify('Audio import failed', `${file.name}: ${message}`)
          outcomes.push({ fileName: file.name, status: 'failed', message })
        }
      }
    }

    for (const { step } of steps) step.cancel()

    return { outcomes }
  })

  let fileInputBinding: ImportProjectBinding | undefined

  const handleDrop = tracked(options.trackEdit, async (event: DragEvent) => {
    event.preventDefault()
    const dt = event.dataTransfer
    const clientX = event.clientX
    const clientY = event.clientY

    const binding = {
      projectId: projectId() ?? '',
      mountedProjectGeneration: options.mountedProjectGeneration(),
    }

    const placeUrlClip = async (
      input: InsertSampleInput | null,
      step: HistoryStep,
    ) => {
      if (!input) return false
      const resolvedInput = await resolveDefaultSampleReference(input)

      if (!resolvedInput) return false
      assertCurrentImport(binding)
      const placement = await resolveDropPlacement(event.clientX, event.clientY, resolvedInput.duration, binding, step)

      if (!placement) return false

      await audioImportTransaction.createAudioSourceClip({
        step,
        trackId: placement.track.id,
        startSec: placement.startSec,
        duration: resolvedInput.duration,
        source: resolvedInput.source,
        url: resolvedInput.url,
        name: resolvedInput.name,
        assetKey: resolvedInput.assetKey,
        sourceKind: resolvedInput.sourceKind,
        autoCreatedTrack: placement.autoCreatedTrack,
      })

      return true
    }

    const samplePayload = dt?.getData(SAMPLE_DRAG_DATA_TYPE)

    if (samplePayload) {
      const step = options.beginStep(binding.projectId)

      if (await placeUrlClip(parseSampleDragData(samplePayload), step).finally(step.cancel)) return
    }

    const files = Array.from(dt?.files ?? [])

    if (files.length === 0) return
    const scroll = getScrollElement()

    if (!scroll) return
    const scrollBounds = scroll.getBoundingClientRect()

    const desiredStart = (options.visibleStartSec?.() ?? 0)
      + (clientX - scrollBounds.left) / options.pixelsPerSecond()

    const dropY = clientYToTimelineTrackY(clientY, scroll)
    const layout = trackLayout()
    const laneIndex = trackIndexAtY(layout, dropY)
    const lane = laneIndex >= 0 ? layout[laneIndex] : undefined
    const capturedTrackId = lane?.trackId
    const tracksAtDrop = tracks()

    const createTrackForDrop = !capturedTrackId
      && (tracksAtDrop.length === 0 || !lane)

    let targetTrackId = capturedTrackId
    let uncommittedCreatedTrack: Track | undefined
    let nextDesiredStart = desiredStart
    const failures: string[] = []
    const reportFailure = (message: string) => failures.push(message)

    // A failed import has removed the track it created, or kept it for what the user put on it: then it is the user's track from here on.
    const releaseCreatedTrack = () => {
      if (uncommittedCreatedTrack && !isActiveProjectTrack(binding.projectId, uncommittedCreatedTrack.id)) targetTrackId = undefined
      uncommittedCreatedTrack = undefined
    }

    const steps = files.map((file) => ({ file, step: options.beginStep(binding.projectId) }))

    for (const { file, step } of steps) {
      if (!isCurrentImport(binding)) break

      if (isMidiFile(file)) {
        await importMidiFile(file, step, { laneTrackId: capturedTrackId, desiredStartSec: nextDesiredStart, binding })
        continue
      }

      let source: Awaited<ReturnType<typeof readAudioFileMetadata>>

      try {
        source = await readAudioFileMetadata(file)
        assertCurrentImport(binding)
      } catch (error) {
        if (isAbortError(error)) break
        const message = error instanceof Error ? error.message : 'Audio file could not be read.'
        reportFailure(`${file.name}: ${message}`)
        continue
      }

      let targetTrack = targetTrackId
        ? tracks().find((track) => track.id === targetTrackId)
        : undefined

      if (targetTrackId && (!targetTrack || !canTrackReceiveAudioClip(targetTrack))) {
        reportFailure(`${file.name}: The drop target cannot receive audio clips.`)
        continue
      }

      if (!targetTrack && createTrackForDrop) {
        try {
          assertCurrentImport(binding)
          targetTrack = await createAudioTrack(binding, step) ?? undefined
          assertCurrentImport(binding)
        } catch (error) {
          if (isAbortError(error)) break
          const message = error instanceof Error ? error.message : 'An audio track could not be created.'
          reportFailure(`${file.name}: ${message}`)
          continue
        }

        if (!targetTrack) {
          reportFailure(`${file.name}: An audio track could not be created.`)
          continue
        }

        targetTrackId = targetTrack.id
        uncommittedCreatedTrack = targetTrack
      }

      if (!targetTrack) {
        reportFailure(`${file.name}: No audio track is available at the drop location.`)
        continue
      }

      try {
        const startSec = resolveClipStartSec(targetTrack, nextDesiredStart, source.durationSec)

        const outcome = await handleFilesInternal(
          file,
          step,
          targetTrack.id,
          nextDesiredStart,
          uncommittedCreatedTrack,
          undefined,
          binding,
          { source, startSec, reportFailure },
        )

        if (outcome.status === 'created' || outcome.status === 'queued') {
          const placementEnd = startSec + source.durationSec
          nextDesiredStart = gridEnabled()
            ? quantizeSecToGrid(placementEnd, bpm(), gridDenominator(), 'ceil')
            : placementEnd
          uncommittedCreatedTrack = undefined
        } else {
          releaseCreatedTrack()
        }
      } catch (error) {
        releaseCreatedTrack()

        if (isAbortError(error)) break
        const message = error instanceof Error ? error.message : 'Audio could not be imported. Please retry the import.'
        reportFailure(`${file.name}: ${message}`)
      }
    }

    for (const { step } of steps) step.cancel()

    if (failures.length > 0 && isCurrentImport(binding)) notify('Audio import failed', failures.join('\n'))
  })

  const handleFileInput = async (input: FileInput) => {
    const file = input.files?.[0]

    if (!file) return
    // Before the import, so the same file can be picked again while it runs.
    input.value = ''
    const binding = fileInputBinding
    fileInputBinding = undefined

    try {
      await importFiles([file], undefined, binding)
    } catch (error) {
      if (isAbortError(error)
        && binding
        && (projectId() !== binding.projectId || options.mountedProjectGeneration() !== binding.mountedProjectGeneration)) {
        notify('Audio import canceled', 'The file was not imported because another project was opened.')

        return
      }

      throw error
    }
  }

  const cancelFileInput = () => { fileInputBinding = undefined }

  const handleAddAudio = async () => {
    // The project the command was given in: another one may be open once a file is picked and read.
    const binding = { projectId: projectId() ?? '', mountedProjectGeneration: options.mountedProjectGeneration() }
    fileInputBinding = undefined

    if (window.showOpenFilePicker) {
      let fileHandle: FileSystemFileHandle | undefined

      try {
        ;[fileHandle] = await window.showOpenFilePicker({
          multiple: false,
          types: [
            { description: 'Audio files', accept: { 'audio/*': audioImportExtensions } },
            { description: 'MIDI files', accept: { 'audio/midi': midiImportExtensions } },
          ],
        })
      } catch (error) {
        if (isAbortError(error)) return
        const fileInput = getFileInput()

        if (fileInput) {
          fileInputBinding = binding
          fileInput.click()
        }

        return
      }

      if (!fileHandle) return

      try {
        const file = await fileHandle.getFile()
        await importFiles([file], undefined, binding)
      } catch (error) {
        if (isAbortError(error)
          && (projectId() !== binding.projectId || options.mountedProjectGeneration() !== binding.mountedProjectGeneration)) {
          notify('Audio import canceled', 'The file was not imported because another project was opened.')
        } else if (!isAbortError(error)) {
          const message = error instanceof Error ? error.message : 'Audio file could not be read.'
          notify('Audio import failed', message)
        }
      }

      return
    }

    const fileInput = getFileInput()

    if (!fileInput) return
    fileInputBinding = binding
    fileInput.click()
  }

  // Quick double-clicks in the assets list would each read the track before the previous clip was added and stack at the same start.
  // One queue per opened project: an insert that hangs in one holds nothing back in another.
  let inserts = { generation: Number.NaN, run: createSerialQueue() }

  const handleInsertSample = (input: InsertSampleInput) => {
    const binding = { projectId: projectId() ?? '', mountedProjectGeneration: options.mountedProjectGeneration() }

    if (inserts.generation !== binding.mountedProjectGeneration) inserts = { generation: binding.mountedProjectGeneration, run: createSerialQueue() }
    const step = options.beginStep(binding.projectId)

    return options.trackEdit(inserts.run(async () => {
      if (!isCurrentImport(binding)) return
      // Read before the sample is awaited, but after the insert queued ahead: that one may have selected a new track.
      const selectedId = selection.selectedTrackId()
      const playhead = playheadSec()
      const sample = await resolveDefaultSampleReference(input)

      if (!sample || !isCurrentImport(binding)) return
      const targetTrack = await ensureTargetAudioTrack(() => createAudioTrack(binding, step), undefined, '[Import] Cannot insert audio into this track', selectedId)

      if (!targetTrack) return

      await audioImportTransaction.createAudioSourceClip({
        step,
        trackId: targetTrack.track.id,
        startSec: resolveClipStartSec(targetTrack.track, playhead, sample.duration),
        duration: sample.duration,
        source: sample.source,
        url: sample.url,
        name: sample.name,
        assetKey: sample.assetKey,
        sourceKind: sample.sourceKind,
        autoCreatedTrack: targetTrack.autoCreated ? targetTrack.track : undefined,
      })
    }).finally(step.cancel))
  }

  return {
    handleDrop,
    handleFileInput,
    cancelFileInput,
    importFiles,
    handleAddAudio,
    handleInsertSample,
  }
}
