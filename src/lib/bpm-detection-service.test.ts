import { expect, test } from "bun:test"
import { detectLoopBpm, getBpmAnalysisFrameCount } from "@daw-browser/audio-engine/bpm-detection"
import type { AudioPcmSourceDescriptor } from "@daw-browser/shared"
import { createBpmDetectionService } from "./bpm-detection-service"

const sampleRate = 44_100
const frameCount = sampleRate * 90
const pageFrames = 16_384

// A 120 BPM click track, so the detector has a tempo to find.
const sampleAt = (frame: number) => (frame % (sampleRate / 2) < 200 ? 1 : 0)

const descriptorReads: Array<{ startFrame?: number; endFrame?: number }> = []

const descriptor: AudioPcmSourceDescriptor = {
  identity: "click-track",
  durationSec: 90,
  frameCount,
  sampleRate,
  channelCount: 1,
  readPages: async function* (options = {}) {
    descriptorReads.push({ startFrame: options.startFrame, endFrame: options.endFrame })
    const end = options.endFrame ?? frameCount

    for (let startFrame = options.startFrame ?? 0; startFrame < end; startFrame += pageFrames) {
      const length = Math.min(pageFrames, end - startFrame)
      const plane = Float32Array.from({ length }, (_, index) => sampleAt(startFrame + index))
      yield { startFrame, frameCount: length, sampleRate, channelCount: 1, planes: [plane] }
    }
  },
}

test("tempo detection reads only the analysis prefix through the source descriptor when no buffer is loaded", async () => {
  const service = createBpmDetectionService()
  const analysisFrames = getBpmAnalysisFrameCount(frameCount, sampleRate)

  const expected = detectLoopBpm({
    channels: [Float32Array.from({ length: analysisFrames }, (_, frame) => sampleAt(frame))],
    sampleRate,
  })

  const result = await service.analyzeClip({
    clip: { id: "clip-1", startSec: 0, duration: 90, buffer: null },
    resolveAudioSource: async () => descriptor,
    canWrite: false,
    autoApply: async () => false,
  })

  expect(analysisFrames).toBeLessThan(frameCount)
  expect(result).toEqual(expected)
  expect(service.getState("clip-1").status).not.toBe("failed")
  expect(descriptorReads).toEqual([{ startFrame: 0, endFrame: analysisFrames }])
})

test("tempo detection reports an unreadable source instead of a missing buffer", async () => {
  const service = createBpmDetectionService()

  await service.analyzeClip({
    clip: { id: "clip-2", startSec: 0, duration: 90, buffer: null },
    resolveAudioSource: async () => { throw new Error("gone") },
    canWrite: false,
    autoApply: async () => false,
  })

  expect(service.getState("clip-2")).toEqual({ status: "failed", message: "The audio could not be read." })
})
