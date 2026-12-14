import { detectLoopBpm, getBpmAnalysisFrameCount, type BpmDetectionResult } from '@daw-browser/audio-engine/bpm-detection'
import { normalizeAudioWarp, type AudioPcmSourceDescriptor } from '@daw-browser/shared'
import type { AudioWarp, Clip } from '@daw-browser/timeline-core/types'
import type { AudioPcmSourceResolver } from '~/lib/audio-pcm-source-resolver'

export type BpmSuggestionState =
  | { status: 'idle' }
  | { status: 'analyzing' }
  | { status: 'suggested'; result: BpmDetectionResult }
  | { status: 'applied'; result: BpmDetectionResult }
  | { status: 'failed'; message: string }

type AnalyzeClipInput = {
  clip: Parameters<AudioPcmSourceResolver>[0] & Pick<Clip<AudioBuffer>, 'audioWarp'>
  resolveAudioSource: AudioPcmSourceResolver
  canWrite: boolean
  autoApply: (audioWarp: AudioWarp) => Promise<boolean>
}

type BpmSuggestionListener = () => void

const HIGH_CONFIDENCE = 0.62

// Only the prefix the detector looks at is read, so a long file is never held whole.
const readAnalysisChannels = async (source: AudioPcmSourceDescriptor) => {
  const analysisFrames = getBpmAnalysisFrameCount(source.frameCount, source.sampleRate)
  const channels = Array.from({ length: source.channelCount }, () => new Float32Array(analysisFrames))

  for await (const page of source.readPages({ startFrame: 0, endFrame: analysisFrames })) {
    const frames = Math.min(page.frameCount, analysisFrames - page.startFrame)

    for (let channelIndex = 0; channelIndex < channels.length; channelIndex++) {
      channels[channelIndex]?.set(page.planes[channelIndex]?.subarray(0, frames) ?? [], page.startFrame)
    }
  }

  return channels
}

export function createBpmDetectionService() {
  const states = new Map<string, BpmSuggestionState>()
  const tokens = new Map<string, number>()
  const listeners = new Set<BpmSuggestionListener>()
  let nextToken = 1

  const notify = () => {
    for (const listener of listeners) listener()
  }

  const setState = (clipId: string, state: BpmSuggestionState) => {
    states.set(clipId, state)
    notify()
  }

  const analyzeClip = async (input: AnalyzeClipInput) => {
    const token = nextToken
    nextToken += 1
    tokens.set(input.clip.id, token)
    setState(input.clip.id, { status: 'analyzing' })

    const source = await input.resolveAudioSource(input.clip).then(
      async (descriptor) => ({ descriptor, channels: await readAnalysisChannels(descriptor) }),
      () => undefined,
    )

    if (!source) {
      if (tokens.get(input.clip.id) === token) setState(input.clip.id, { status: 'failed', message: 'The audio could not be read.' })

      return null
    }

    const result = detectLoopBpm({
      channels: source.channels,
      sampleRate: source.descriptor.sampleRate,
    })

    if (tokens.get(input.clip.id) !== token) return result

    if (!result) {
      setState(input.clip.id, { status: 'failed', message: 'No confident loop tempo was found.' })

      return null
    }

    if (result.confidence >= HIGH_CONFIDENCE && input.canWrite) {
      const audioWarp = normalizeAudioWarp({
        enabled: true,
        sourceBpm: result.bpm,
        mode: 'stretch',
      })

      const applied = audioWarp ? await input.autoApply(audioWarp) : false
      setState(input.clip.id, applied ? { status: 'applied', result } : { status: 'suggested', result })

      return result
    }

    setState(input.clip.id, { status: 'suggested', result })

    return result
  }

  const markApplied = (clipId: string) => {
    const state = states.get(clipId)

    if (state?.status !== 'suggested') return
    setState(clipId, { status: 'applied', result: state.result })
  }

  return {
    analyzeClip,
    markApplied,
    getState: (clipId: string) => states.get(clipId) ?? { status: 'idle' },
    subscribe: (listener: BpmSuggestionListener) => {
      listeners.add(listener)

      return () => listeners.delete(listener)
    },
  }
}

export type BpmDetectionService = ReturnType<typeof createBpmDetectionService>
