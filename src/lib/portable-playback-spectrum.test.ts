import { expect, test } from "bun:test"
import { nativeGraphNodeId } from "@daw-browser/audio-engine/native-host-wire"
import type { SpectrumFrame } from "@daw-browser/audio-engine/audio-engine"
import { createPlaybackSpectrum } from "./portable-playback-spectrum"

type SpectrumTapFrame = { data: Float32Array; sampleRate: number; nodeId: bigint; fftSize: number; binCount: number }

const settings = { block: 2048, channel: "both" } as const
const frameOf = (trackId: string): SpectrumTapFrame => ({ data: new Float32Array([1]), sampleRate: 44100, nodeId: nativeGraphNodeId(trackId), fftSize: 2, binCount: 1 })

const setup = () => {
  const spectrum = createPlaybackSpectrum({ playing: true, activeGraph: undefined })
  let push: ((frame: SpectrumTapFrame) => void) | undefined

  spectrum.attach({
    selectSpectrum: () => undefined,
    onSpectrum: (listener) => {
      push = listener

      return () => true
    },
  })

  return { spectrum, push: (frame: SpectrumTapFrame) => push?.(frame) }
}

test("a new subscriber is not called on subscribe, it starts empty", () => {
  const { spectrum } = setup()
  const heard: Array<SpectrumFrame | null> = []
  spectrum.subscribe("track-a", settings, (frame) => heard.push(frame))
  expect(heard).toEqual([])
})

test("only a subscriber that received a frame is cleared when the analysed node changes", () => {
  const { spectrum, push } = setup()
  const first: Array<SpectrumFrame | null> = []
  const second: Array<SpectrumFrame | null> = []
  spectrum.subscribe("track-a", settings, (frame) => first.push(frame))
  const received = frameOf("track-a")
  push(received)
  spectrum.subscribe("track-b", settings, (frame) => second.push(frame))
  expect(first).toEqual([received, null])
  expect(second).toEqual([])
})
