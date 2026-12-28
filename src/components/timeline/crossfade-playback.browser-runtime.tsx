// Page side of the crossfade playback E2E (driver: crossfade-playback.browser.test.ts).
//
// The real playback compile, useTimelinePlayback, portable controller, WASM core and a real AudioContext in Chromium play two touching clips of
// one file whose second clip reads from the file's start, so the cut is a hard jump. The output is captured sample by sample from a worklet
// tap and compared with the crossfade worked out from the file's own formula.
//
// How it could fail, and the scenario that catches each
// - The crossfade is not scheduled, so the clips cut hard             -> the captured region matches the mix, not either clip alone
// - The outgoing clip stops at its end instead of playing on          -> the first half of the region holds the outgoing clip's tail
// - The incoming clip starts at its start instead of before it        -> the second half of the region holds the incoming clip's pre-roll
// - The two sides do not add up to the same gain                      -> the largest difference from the mix stays below 1e-3
import '~/index.css'
import type { JsonValue } from '@daw-browser/shared'
import { normalizeClipFades } from '@daw-browser/timeline-core/clip-fades'
import type { Track } from '@daw-browser/timeline-core/types'
import { createLocalAsset } from '~/lib/local-assets'
import { createLocalProject } from '~/lib/local-project-db'
import { audioTrack, bodySec, freezeWav, playScenario, rate, sound, tailSec } from '~/components/timeline/track-freeze-rig'

const results: Record<string, boolean> = {}
const data: Record<string, JsonValue> = {}
const fileSec = bodySec + tailSec

// The freeze file's formula (see freezeWav): 440 Hz, the right channel half the left, a decay over the tail.
const fileLeft = (sec: number) => {
  if (sec < 0 || sec >= fileSec) return 0
  const decay = sec < bodySec ? 1 : 1 - (sec - bodySec) / tailSec

  return 0.5 * Math.sin(2 * Math.PI * 440 * Math.fround(Math.round(sec * rate)) / rate) * decay
}

const main = async () => {
  const project = await createLocalProject('Crossfade playback ' + crypto.randomUUID())
  const asset = await createLocalAsset({ projectId: project.id, file: freezeWav(), metadata: { sourceKind: 'upload', durationSec: fileSec, sampleRate: rate, channelCount: 2 } })
  const firstStart = 0.5
  const length = 1.25
  const border = firstStart + length
  const span = 0.2
  const base = audioTrack('xf', asset.id)
  const template = base.clips[0]!

  const track: Track = {
    ...base,
    clips: [
      { ...template, id: 'xf-a', startSec: firstStart, duration: length, bufferOffsetSec: 0 },
      { ...template, id: 'xf-b', startSec: border, duration: length, bufferOffsetSec: 0, fades: normalizeClipFades({ fadeInSec: span, crossfadeBeforeSec: span }, length) },
    ],
  }

  const run = await playScenario({ projectId: project.id, tracks: () => [track], bpm: () => 120, captureSec: 3.2 })
  const left = run.pcm.left
  const onset = left.findIndex((value) => Math.abs(value) > sound)

  // The first clip's first frame, found from its onset; the mix is then worked out per frame from there.
  const mixAt = (frame: number, origin: number) => {
    const sec = (frame - origin) / rate
    const gain = Math.min(1, Math.max(0, (sec - (border - span)) / (2 * span)))
    const first = sec >= firstStart && sec < border + span ? fileLeft(sec - firstStart) * (1 - gain) : 0
    const second = sec >= border - span && sec < border + length ? fileLeft(sec - (border - span) - 0) * gain : 0

    return first + second
  }

  const errorFor = (origin: number) => {
    let worst = 0
    let worstFrame = 0

    for (let frame = onset + 200; frame < left.length - 4000; frame += 1) {
      const difference = Math.abs(left[frame]! - mixAt(frame, origin))

      if (difference > worst) { worst = difference; worstFrame = frame }
    }

    return { worst, worstFrame }
  }

  const candidates = [-3, -2, -1, 0, 1, 2, 3].map((shift) => ({ shift, ...errorFor(onset - Math.round(firstStart * rate) + shift) }))
  const best = candidates.reduce((current, candidate) => candidate.worst < current.worst ? candidate : current)
  const regionStart = onset - Math.round(firstStart * rate) + Math.round((border - span) * rate) + best.shift
  const regionMid = regionStart + Math.round(span * rate)
  const peak = (from: number, to: number) => left.slice(from, to).reduce((largest, value) => Math.max(largest, Math.abs(value)), 0)

  data.crossfadePlayback = { onset, best, faults: run.faults, regionStart, midPeak: peak(regionMid - 400, regionMid + 400) }
  results['the-captured-region-matches-the-crossfade-mix'] = onset > 0 && best.worst < 1e-3
  results['playback-reports-no-fault'] = run.faults.length === 0
  results['the-outgoing-tail-and-incoming-pre-roll-are-both-heard-in-the-region'] = peak(regionStart + 200, regionMid) > 0.05 && peak(regionMid, regionStart + 2 * Math.round(span * rate) - 200) > 0.05

  Object.defineProperty(window, '__browserFixtureData', { value: data, configurable: true })
  Object.defineProperty(window, '__browserFixtureResults', { value: results, configurable: true })
}

main().catch((error) => {
  Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) })
})
