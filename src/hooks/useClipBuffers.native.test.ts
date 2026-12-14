import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { AudioEngine } from "@daw-browser/audio-engine/audio-engine"
import type { Track } from "@daw-browser/timeline-core/types"
import type { readLocalOrCloudAssetFile } from "~/lib/cloud-asset-cache"
import { useClipBuffers } from "./useClipBuffers"

class TestAudioBuffer implements AudioBuffer {
  readonly duration = 1
  readonly length = 44_100
  readonly numberOfChannels = 1
  readonly sampleRate = 44_100
  copyFromChannel(destination: Float32Array, _channelNumber: number, _bufferOffset?: number) {
    destination.fill(0)
  }
  copyToChannel(_source: Float32Array, _channelNumber: number, _bufferOffset?: number) {}
  getChannelData(_channel: number) {
    return new Float32Array(this.length)
  }
}

const file = new File(["audio"], "one.wav", { type: "audio/wav" })

const clip = (id: string, sourceAssetKey: string): Track<AudioBuffer>["clips"][number] => ({
  id,
  name: id,
  buffer: null,
  startSec: 0,
  duration: 1,
  color: "#fff",
  sourceAssetKey,
  sourceDurationSec: 1,
  sourceSampleRate: 44_100,
  sourceChannelCount: 1,
})

const track = (clips: Track<AudioBuffer>["clips"]): Track<AudioBuffer> => ({ id: "track-1", name: "Track 1", volume: 1, clips })

// The native renderer plays from the file, so loading a clip must never decode it.
const harness = (input: {
  retainDecodedAudio: boolean
  tracks: Track<AudioBuffer>[]
  readAsset?: () => ReturnType<typeof readLocalOrCloudAssetFile>
  readUrl?: (url: string) => Promise<Blob>
}) => {
  const audioEngine = new AudioEngine()
  const decoded: number[] = []

  audioEngine.decodeAudioData = async () => {
    decoded.push(1)

    return new TestAudioBuffer()
  }

  const inspected: Blob[] = []

  return createRoot((dispose) => ({
    dispose,
    decoded,
    inspected,
    buffers: useClipBuffers({
      audioEngine,
      projectId: () => "project:1",
      tracks: () => input.tracks,
      onBufferChange: () => undefined,
      retainDecodedAudio: input.retainDecodedAudio,
      mediaProbe: {
        readAsset: input.readAsset ?? (async () => ({ status: "ready", file, source: "local" })),
        readUrl: input.readUrl ?? (async () => file),
        inspect: async (source) => {
          inspected.push(source)
        },
      },
    }),
  }))
}

test("native loading verifies the file once and marks every clip of that asset ready without a decoded buffer", async () => {
  const tracks = [track([clip("a", "asset:1"), clip("b", "asset:1"), clip("c", "asset:2")])]
  const { buffers, decoded, inspected, dispose } = harness({ retainDecodedAudio: false, tracks })

  await buffers.preload("a")
  expect(decoded).toEqual([])
  expect(inspected).toHaveLength(1)
  expect(buffers.getBuffer("a")).toBeUndefined()
  expect(buffers.hasMedia("a")).toBe(true)
  expect(buffers.hasMedia("b")).toBe(true)
  expect(buffers.hasMedia("c")).toBe(false)
  await buffers.preload("b")
  expect(inspected).toHaveLength(1)
  dispose()
})

test("native loading reports a missing or denied file as the clip's media status", async () => {
  const tracks = [track([clip("a", "asset:1")])]

  const missing = harness({ retainDecodedAudio: false, tracks, readAsset: async () => ({ status: "missing" }) })
  await missing.buffers.preload("a")
  expect(missing.buffers.hasMedia("a")).toBe(false)
  expect(missing.buffers.getMediaStatus("a")).toBe("missing")
  missing.dispose()

  const denied = harness({ retainDecodedAudio: false, tracks, readAsset: async () => ({ status: "permission-denied" }) })
  await denied.buffers.preload("a")
  expect(denied.buffers.getMediaStatus("a")).toBe("permission-denied")
  denied.dispose()
})

test("native loading of a restored clip that is not in the tracks yet reads its sample url and keeps no buffer", async () => {
  const urls: string[] = []

  const { buffers, decoded, dispose } = harness({
    retainDecodedAudio: false,
    tracks: [],
    readUrl: async (url) => {
      urls.push(url)

      return file
    },
  })

  await buffers.preload("restored", "https://samples.example/one.wav")
  expect(urls).toEqual(["https://samples.example/one.wav"])
  expect(decoded).toEqual([])
  expect(buffers.getBuffer("restored")).toBeUndefined()
  expect(buffers.hasMedia("restored")).toBe(true)
  dispose()
})

test("buffers written by import or recording mark the clip ready and are not retained when native", () => {
  const { buffers, dispose } = harness({ retainDecodedAudio: false, tracks: [] })

  buffers.writer.storeBuffer("imported", new TestAudioBuffer())
  expect(buffers.getBuffer("imported")).toBeUndefined()
  expect(buffers.hasMedia("imported")).toBe(true)
  buffers.writer.removeBuffer("imported")
  expect(buffers.hasMedia("imported")).toBe(false)
  dispose()
})

test("clearing the clip caches forgets which media was ready", async () => {
  const { buffers, dispose } = harness({ retainDecodedAudio: false, tracks: [track([clip("a", "asset:1")])] })

  await buffers.preload("a")
  buffers.clearClipBufferCaches()
  expect(buffers.hasMedia("a")).toBe(false)
  dispose()
})
