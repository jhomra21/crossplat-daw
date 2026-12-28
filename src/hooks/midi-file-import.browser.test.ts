import { expect, test } from 'bun:test'
import { mkdir } from 'node:fs/promises'
import { z } from 'zod'
import { agentBrowser } from '~/test-support/agent-browser'

// Drives the real drop, picker and file-input routes of useTimelineClipImport in Chromium against real IndexedDB
// timeline rows, with .mid files generated in the page. Only the track-creation callback is the app's own
// (repository createTrack), so tracks, clips and their notes are read back from storage after each import.
const sourceRoot = new URL('..', import.meta.url).pathname

const fixture = `
import { createRoot, createSignal } from 'solid-js'
import { useTimelineClipImport } from '${sourceRoot}hooks/useTimelineClipImport'
import { useTimelineDragDrop } from '${sourceRoot}hooks/useTimelineDragDrop'
import { useTimelineSelectionState } from '${sourceRoot}hooks/useTimelineSelectionState'
import { createLocalProject } from '${sourceRoot}lib/local-project-db'
import { createLocalTimelineRepository } from '${sourceRoot}lib/timeline-repository/local-timeline-repository'
import { toLocalTimelineTrack } from '${sourceRoot}lib/timeline-repository/track-row-adapter'
import { smf, smfTrack } from '${sourceRoot}test-support/smf'

const unhandled = []
window.addEventListener('unhandledrejection', event => { unhandled.push(String(event.reason)); event.preventDefault() })

const note = (delta, pitch, length, velocity = 100) => [{ delta, on: pitch, velocity }, { delta: length, off: pitch }]
const midFile = (name, bytes) => new File([bytes], name, { type: 'audio/midi' })
const dense = (perBar, bars) => {
  const spacing = 1920 / perBar
  return Array.from({ length: perBar * bars }, (_, index) => [{ delta: index === 0 ? 0 : spacing / 2, on: 40 + (index % 40) }, { delta: spacing / 2, off: 40 + (index % 40) }]).flat()
}
const wav = () => {
  const frames = 22050
  const view = new DataView(new ArrayBuffer(44 + frames * 2))
  const text = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)) }
  text(0, 'RIFF'); view.setUint32(4, 36 + frames * 2, true); text(8, 'WAVE'); text(12, 'fmt ')
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, 44100, true); view.setUint32(28, 88200, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true)
  text(36, 'data'); view.setUint32(40, frames * 2, true)
  return new File([new Uint8Array(view.buffer)], 'tone.wav', { type: 'audio/wav' })
}

// Two bars of notes with a tempo meta that must not change anything: beat 0 for one beat, beat 4 for two beats at velocity 50.
const single = () => midFile('single.mid', smf({ format: 0, ppq: 480, tracks: [smfTrack([{ delta: 0, tempo: 250000 }, ...note(0, 60, 480, 127), ...note(1440, 64, 960, 50)], 'Lead')] }))
const multi = () => midFile('multi.mid', smf({ format: 1, tracks: [smfTrack([{ delta: 0, tempo: 500000 }]), smfTrack(note(0, 60, 480), 'Bass'), smfTrack([], 'Silent'), smfTrack(note(480, 72, 480), 'Lead')] }))
const big = () => midFile('big.mid', smf({ ppq: 480, tracks: [smfTrack(dense(96, 12), 'Busy')] }))
const overfull = () => midFile('overfull.mid', smf({ ppq: 480, tracks: [smfTrack(dense(960, 1), 'Impossible'), smfTrack(note(0, 60, 480), 'Fine')] }))
const files = {
  single, multi, big, overfull,
  garbage: () => midFile('garbage.mid', new TextEncoder().encode('this is not a midi file at all')),
  truncated: () => midFile('truncated.mid', smf({ tracks: [smfTrack(note(0, 60, 480))] }).slice(0, -6)),
  smpte: () => midFile('smpte.mid', smf({ division: 0xe728, tracks: [smfTrack(note(0, 60, 480))] })),
  silent: () => midFile('silent.mid', smf({ tracks: [smfTrack([{ delta: 0, tempo: 500000 }])] })),
}

const withFiles = list => { const transfer = new DataTransfer(); for (const file of list) transfer.items.add(file); return transfer }
const settled = promise => promise.then(() => 'resolved', error => 'rejected: ' + error)

// kinds: the lanes the project starts with, top to bottom. A lane is 80 px tall below the 56 px header.
const mount = async (name, kinds, options = {}) => {
  const project = await createLocalProject(name)
  const repository = createLocalTimelineRepository(project.id)
  for (const track of (await repository.loadSnapshot()).tracks) await repository.deleteTrack(track.id)
  for (const kind of kinds) await repository.createTrack({ kind })
  const fresh = async current => (await repository.loadSnapshot()).tracks.map(track => ({ ...(current.find(item => item.id === track.id) ?? track), clips: current.find(item => item.id === track.id)?.clips ?? [], index: track.index }))
  const [tracks, setTracks] = createSignal(await fresh([]))
  const [projectId] = createSignal(project.id)
  const selection = useTimelineSelectionState({ projectId, tracks })
  const trackLayout = () => tracks().map((track, index) => ({ trackId: track.id, topPx: index * 80, heightPx: 80, clipLaneHeightPx: 80, automationHeightPx: 0, depth: 0 }))
  const notices = []
  const history = []
  const drops = []
  let fallbackPickerOpens = 0
  const scroll = document.createElement('div')
  scroll.style.cssText = 'position:fixed;left:0;top:0;width:800px;height:400px'
  document.body.append(scroll)
  let dispose
  const importer = createRoot(cleanup => {
    dispose = cleanup
    const handlers = useTimelineClipImport({
      audioEngine: {}, tracks, trackLayout,
      insertLocalClip: (trackId, clip) => setTracks(current => current.map(track => track.id === trackId ? { ...track, clips: [...track.clips, clip] } : track)),
      removeLocalClips: ids => { const removed = new Set(ids); setTracks(current => current.map(track => ({ ...track, clips: track.clips.filter(clip => !removed.has(clip.id)) }))) },
      selection,
      playheadSec: () => 0, projectId, mountedProjectGeneration: () => 1, userId: () => undefined,
      clipBuffers: { writer: { storeBuffer() {}, storeBuffers() {}, removeBuffer() {} }, preload: async () => {}, uploadToR2: async () => null },
      getScrollElement: () => scroll,
      getFileInput: () => ({ click: () => { fallbackPickerOpens += 1 } }),
      bpm: () => 120, timeSignature: () => ({ numerator: 4, denominator: 4 }),
      gridEnabled: () => true, gridDenominator: () => 4, pixelsPerSecond: () => 100, visibleStartSec: () => 0,
      createTimelineTrack: async trackOptions => {
        const row = await repository.createTrack({ kind: trackOptions?.kind, index: trackOptions?.index })
        const created = toLocalTimelineTrack(row)
        setTracks(await fresh([...tracks(), created]))
        return created
      },
      removeCreatedTrack: async (id, track) => {
        const removed = await createLocalTimelineRepository(id).deleteUnusedTrack(track)
        if (removed) setTracks(current => current.filter(entry => entry.id !== track.id))
        return removed
      },
      beginStep: () => ({ commit: entries => { if (entries.length > 0) history.push(entries.length > 1 ? 'section-edit:' + entries.map(child => child.type).join(',') : entries[0].type) }, cancel() {} }), trackEdit: (edit) => edit,
      onLocalSaveFailed: (_projectId, message) => notices.push({ surface: 'save-failure', message }),
      notify: (title, message) => notices.push({ surface: 'dialog', title, message }),
    })
    useTimelineDragDrop({
      trackLayout, rootElement: () => undefined, scrollElement: () => scroll,
      onDrop: event => { const drop = handlers.handleDrop(event); drops.push(settled(drop)); return drop },
    })
    return handlers
  })
  if (options.freezeFirst) setTracks(current => current.map((track, index) => index === 0 ? { ...track, freeze: { frozen: true } } : track))
  const drop = async (list, laneIndex, clientX = 230) => {
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: withFiles(list), clientX, clientY: laneIndex === undefined ? 300 : 56 + laneIndex * 80 + 10, cancelable: true, bubbles: true }))
    return (await Promise.all(drops.splice(0))).find(result => result !== 'resolved') ?? 'resolved'
  }
  const state = async () => {
    const snapshot = await createLocalTimelineRepository(project.id).loadSnapshot()
    const rows = snapshot.tracks.toSorted((left, right) => left.index - right.index)
    return {
      kinds: rows.map(track => track.kind ?? 'audio'),
      lanes: rows.map(track => snapshot.clips.filter(clip => clip.trackId === track.id).toSorted((left, right) => left.startSec - right.startSec).map(clip => ({
        name: clip.name, startSec: clip.startSec, duration: clip.duration, notes: (clip.midi?.notes ?? []).map(item => ({ beat: item.beat, length: item.length, pitch: item.pitch, velocity: Math.round((item.velocity ?? 0) * 127) })),
      }))),
      projected: tracks().map(track => track.clips.length),
      notices: notices.splice(0),
      history: history.splice(0),
      fallbackPickerOpens,
    }
  }
  return {
    drop, state,
    pick: file => { window.showOpenFilePicker = async () => [{ getFile: async () => file }]; return settled(importer.handleAddAudio()) },
    input: file => settled(importer.handleFileInput({ files: withFiles([file]).files, value: '' })),
    select: index => selection.setSelectedTrackId(tracks()[index].id),
    dispose: () => { dispose(); scroll.remove() },
  }
}

const close = (left, right) => Math.abs(left - right) < 1e-6
const pitches = clip => clip.notes.map(item => item.pitch).join(',')

window.midiImportResults = async () => {
  const results = {}
  const evidence = {}
  const run = async (name, kinds, act, check, options) => {
    const view = await mount(name, kinds, options)
    const settlement = await act(view)
    const after = await view.state()
    evidence[name] = { settlement, ...after }
    results[name + ':settled'] = settlement === 'resolved'
    results[name] = check(after)
    view.dispose()
  }
  const failed = (after, kinds) => after.notices.length === 1 && after.notices[0].title === 'MIDI import failed'
    && JSON.stringify(after.kinds) === JSON.stringify(kinds) && after.lanes.every(lane => lane.length === 0) && after.history.length === 0

  await run('drop-on-instrument-lane', ['instrument'], view => view.drop([single()], 0), after => {
    const [clip, ...rest] = after.lanes[0]
    return rest.length === 0 && after.kinds.length === 1 && after.notices.length === 0
      && close(clip.startSec, 2.5) && close(clip.duration, 4)
      && JSON.stringify(clip.notes) === JSON.stringify([{ beat: 0, length: 1, pitch: 60, velocity: 127 }, { beat: 4, length: 2, pitch: 64, velocity: 50 }])
      && after.history.join() === 'clip-create' && after.projected[0] === 1
  })
  await run('drop-on-audio-lane-makes-instrument-track-below', ['audio', 'audio'], view => view.drop([single()], 0), after =>
    JSON.stringify(after.kinds) === JSON.stringify(['audio', 'instrument', 'audio'])
    && after.lanes[0].length === 0 && after.lanes[1].length === 1 && after.lanes[2].length === 0
    && after.history.join() === 'track-duplicate' && after.notices.length === 0)
  await run('drop-below-tracks-appends-instrument-track', ['audio'], view => view.drop([single()], undefined), after =>
    JSON.stringify(after.kinds) === JSON.stringify(['audio', 'instrument']) && after.lanes[1].length === 1 && after.lanes[0].length === 0)
  await run('drop-in-empty-project', [], view => view.drop([single()], undefined), after =>
    JSON.stringify(after.kinds) === JSON.stringify(['instrument']) && after.lanes[0].length === 1)
  await run('multi-track-on-instrument-lane', ['instrument', 'audio'], view => view.drop([multi()], 0), after =>
    JSON.stringify(after.kinds) === JSON.stringify(['instrument', 'instrument', 'audio'])
    && pitches(after.lanes[0][0]) === '60' && pitches(after.lanes[1][0]) === '72' && after.lanes[2].length === 0
    && after.lanes[1][0].notes[0].beat === 1 && close(after.lanes[0][0].startSec, after.lanes[1][0].startSec)
    && after.history.join() === 'section-edit:clip-create,track-duplicate')
  await run('multi-track-on-audio-lane', ['audio', 'audio'], view => view.drop([multi()], 0), after =>
    JSON.stringify(after.kinds) === JSON.stringify(['audio', 'instrument', 'instrument', 'audio'])
    && pitches(after.lanes[1][0]) === '60' && pitches(after.lanes[2][0]) === '72'
    && after.history.join() === 'section-edit:track-duplicate,track-duplicate')
  await run('over-cap-track-splits-into-back-to-back-clips', ['instrument'], view => view.drop([big()], 0), after => {
    const clips = after.lanes[0]
    return clips.length > 1 && clips.reduce((total, clip) => total + clip.notes.length, 0) === 1152
      && clips.every(clip => clip.notes.length <= 500)
      && clips.every((clip, index) => index === 0 || close(clip.startSec, clips[index - 1].startSec + clips[index - 1].duration))
      && after.history.length === 1 && after.history[0].startsWith('section-edit:')
  })
  await run('bar-over-cap-refuses-that-track-only', ['instrument'], view => view.drop([overfull()], 0), after =>
    after.notices.length === 1 && after.notices[0].title === 'MIDI import failed' && after.notices[0].message.includes('Impossible')
    && after.lanes[0].length === 1 && pitches(after.lanes[0][0]) === '60' && after.kinds.length === 1)
  for (const kind of ['garbage', 'truncated', 'smpte', 'silent']) {
    await run('error:' + kind, ['instrument'], view => view.drop([files[kind]()], 0), after => failed(after, ['instrument']))
  }
  await run('error:frozen-lane', ['instrument'], view => view.drop([single()], 0), after => after.notices.length === 1 && after.notices[0].title === 'MIDI import refused'
    && after.kinds.length === 1 && after.lanes[0].length === 0 && after.history.length === 0, { freezeFirst: true })
  await run('mixed-audio-and-midi-drop', ['audio'], view => view.drop([wav(), single()], 0), after =>
    JSON.stringify(after.kinds) === JSON.stringify(['audio', 'instrument']) && after.lanes[0].length === 1 && after.lanes[1].length === 1)
  await run('picker-imports-onto-selected-instrument-track', ['instrument'], async view => { view.select(0); return await view.pick(single()) }, after =>
    after.lanes[0].length === 1 && after.kinds.length === 1 && after.fallbackPickerOpens === 0 && after.notices.length === 0)
  await run('file-input-creates-a-track-when-none-is-selected', ['audio'], view => view.input(single()), after =>
    JSON.stringify(after.kinds) === JSON.stringify(['audio', 'instrument']) && after.lanes[1].length === 1)

  await new Promise(resolve => requestIdleCallback(resolve))
  results['no-unhandled-rejections'] = unhandled.length === 0
  return { results, evidence, unhandled: unhandled.splice(0) }
}
`

const resultSchema = z.object({
  results: z.record(z.string(), z.boolean()),
  evidence: z.record(z.string(), z.unknown()),
  unhandled: z.array(z.string()),
})

test('dropping, picking or choosing a .mid file imports notes as MIDI clips and reports every failure', async () => {
  const directory = `/tmp/daw-midi-file-import-${crypto.randomUUID()}`
  const browser = agentBrowser(`midi-file-import-${crypto.randomUUID()}`)
  await mkdir(directory, { recursive: true })
  await Bun.write(`${directory}/fixture.js`, fixture)

  const build = await Bun.build({
    entrypoints: [`${directory}/fixture.js`],
    target: 'browser',
    format: 'esm',
    outdir: directory,
    naming: 'bundle.js',
    plugins: [{
      name: 'single-solid',
      setup(builder) {
        builder.onResolve({ filter: /^solid-js$/ }, () => ({ path: new URL('../../node_modules/solid-js/dist/solid.js', import.meta.url).pathname }))
      },
    }],
  })

  expect(build.success).toBe(true)

  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === '/bundle.js') return new Response(Bun.file(`${directory}/bundle.js`), { headers: { 'content-type': 'text/javascript' } })

      return new Response('<!doctype html><script type="module" src="/bundle.js"></script>', { headers: { 'content-type': 'text/html' } })
    },
  })

  try {
    await browser('open', `http://localhost:${server.port}/`)
    const output = resultSchema.parse(JSON.parse(await browser('eval', 'window.midiImportResults()')))
    await Bun.write(`${directory}/results.json`, JSON.stringify(output, null, 2))
    console.log(`midi-file-import evidence: ${directory}/results.json`)
    expect(output.unhandled).toEqual([])
    expect(Object.entries(output.results).filter(([, passed]) => !passed).map(([name]) => name)).toEqual([])
  } finally {
    await browser('close').catch(() => undefined)
    server.stop(true)
  }
}, 180_000)
