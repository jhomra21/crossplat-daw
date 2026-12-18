// What the audio core's spectrum analysis posts (daw_audio_core_wasm_graph_spectrum_poll): the levels of one finished
// analysis, 0..1 over -90..0 dBFS, the same display scale the native host's frames carry.
//   u64 node id, u32 sample rate, u32 fft size, u32 bin count, u32 reserved, then one float32 level per bin.

export const spectrumFrameHeaderBytes = 24

// Assignable to the app's SpectrumFrame; defined here so the protocol, which the API typechecks, stays clear of the metering runtime.
export type SpectrumTapFrame = {
  data: Float32Array
  sampleRate: number
  nodeId: bigint
  fftSize: number
  binCount: number
}

const maximumFftSize = 16384

const binCountOf = (view: DataView, offset: number, littleEndian: boolean) => view.getUint32(offset + 16, littleEndian)

// A frame's bin count is half its FFT size, a power of two the core can run, and the bytes are exactly the header and the bins.
const binCountMatchesFftSize = (fftSize: number, binCount: number) => (
  binCount * 2 === fftSize && fftSize >= 2 && fftSize <= maximumFftSize && (fftSize & (fftSize - 1)) === 0
)

export const spectrumFrameBytesValid = (bytes: Uint8Array) => {
  if (bytes.byteLength < spectrumFrameHeaderBytes) return false
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const binCount = binCountOf(view, 0, true)

  return binCountMatchesFftSize(view.getUint32(12, true), binCount) && bytes.byteLength === spectrumFrameHeaderBytes + binCount * Float32Array.BYTES_PER_ELEMENT
}

export const decodeSpectrumFrame = (view: DataView, offset: number, littleEndian: boolean): SpectrumTapFrame | null => {
  if (view.byteLength < offset + spectrumFrameHeaderBytes) return null
  const fftSize = view.getUint32(offset + 12, littleEndian)
  const binCount = binCountOf(view, offset, littleEndian)

  if (!binCountMatchesFftSize(fftSize, binCount) || view.byteLength < offset + spectrumFrameHeaderBytes + binCount * Float32Array.BYTES_PER_ELEMENT) return null
  const data = new Float32Array(binCount)

  for (let bin = 0; bin < binCount; bin += 1) data[bin] = view.getFloat32(offset + spectrumFrameHeaderBytes + bin * Float32Array.BYTES_PER_ELEMENT, littleEndian)

  return { data, sampleRate: view.getUint32(offset + 8, littleEndian), nodeId: view.getBigUint64(offset, littleEndian), fftSize, binCount }
}
