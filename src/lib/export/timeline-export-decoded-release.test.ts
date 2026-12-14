import "fake-indexeddb/auto"
import { expect, test } from "bun:test"
import { createExportQueue } from "~/lib/export/export-queue"
import { createTimelineExportService, type TimelineExportInput } from "~/lib/export/timeline-export-service"
import type { RuntimeTrack } from "~/lib/timeline-runtime-types"

class TestAudioBuffer implements AudioBuffer {
  readonly duration = 0.001
  readonly length = 44
  readonly numberOfChannels = 2
  readonly sampleRate = 44_100
  copyFromChannel(destination: Float32Array, _channelNumber: number, _bufferOffset?: number) {
    destination.fill(0)
  }
  copyToChannel(_source: Float32Array, _channelNumber: number, _bufferOffset?: number) {}
  getChannelData(_channel: number) {
    return new Float32Array(this.length)
  }
}

const settings: TimelineExportInput = {
  range: { mode: "whole" },
  formats: ["wav"],
  render: { sampleRate: 44_100, numberOfChannels: 2, normalization: { mode: "none" }, tail: { mode: "none" } },
  encoding: { bitrateByFormat: {}, wav: { codec: "pcm-s16", dither: "none" } },
}

const outputTargets = {
  async createMixdownTarget() {
    return { openFile: async () => undefined, saveBuffer: async () => ({ destination: "cloud" as const, name: "x.wav", url: "https://samples.example/x.wav" }) }
  },
  async createStemTarget() {
    throw new Error("unexpected stem target")
  },
}

const runExport = async (finish: "success" | "failure") => {
  const decoded = new TestAudioBuffer()
  let renderedTracks: RuntimeTrack[] = []
  let loadedBuffer: AudioBuffer | null | undefined

  const tracks: RuntimeTrack[] = [{
    id: "track-1",
    name: "Track",
    volume: 1,
    clips: [{ id: "clip-1", name: "Clip", color: "#fff", startSec: 0, duration: 0.001, sourceAssetKey: "asset:1", buffer: null }],
  }]

  const queue = createExportQueue(() => "job-release")

  const service = createTimelineExportService({
    queue,
    getProjectGeneration: () => 1,
    runTimelineExport: async (input) => {
      renderedTracks = input.getTracks()
      const [clip] = renderedTracks.flatMap((track) => track.clips)

      if (!clip) throw new Error("Expected a clip.")
      await input.loadCapturedClipBuffer(clip, input.signal)
      loadedBuffer = clip.buffer

      if (finish === "failure") throw new Error("render failed")

      return { type: "success", outputs: [] }
    },
    getTracks: () => tracks,
    getBpm: () => 120,
    getMasterVolume: () => 1,
    getProjectId: () => "cloud-project",
    getUserId: () => "user-1",
    getCloudRenderRows: () => ({ effects: [], automationEnvelopes: [] }),
    getAutomationPatches: () => [],
    getEffectsExportSnapshot: () => undefined,
    getSidechainRoutes: () => [],
    loadCapturedClipBuffer: async () => ({ status: "ready", buffer: decoded }),
  })

  await service.enqueueTimelineExport(settings, outputTargets).catch(() => undefined)
  queue.dispose()

  return { decoded, loadedBuffer, finalBuffer: renderedTracks[0]?.clips[0]?.buffer }
}

test("an export releases the audio it decoded when it finishes", async () => {
  const { decoded, loadedBuffer, finalBuffer } = await runExport("success")

  expect(loadedBuffer).toBe(decoded)
  expect(finalBuffer).toBeFalsy()
})

test("an export releases the audio it decoded when it fails", async () => {
  const { decoded, loadedBuffer, finalBuffer } = await runExport("failure")

  expect(loadedBuffer).toBe(decoded)
  expect(finalBuffer).toBeFalsy()
})
