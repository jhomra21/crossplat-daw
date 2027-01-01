import { DawPortableAudioCoreHost } from './daw-portable-audio-core-host-v2.js'

class DawPortableAudioCoreProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super()
    this.wasmModule = options.processorOptions && options.processorOptions.wasmModule
    this.host = new DawPortableAudioCoreHost({
      sampleRate,
      // The planes of a written page go back to the page that sent them, which reads the next one into them.
      postMessage: (message, planes) => (Array.isArray(planes)
        ? this.port.postMessage({ ...message, planes }, [...new Set(planes.map((plane) => plane.buffer))])
        : this.port.postMessage(message)),
      close: () => this.port.close(),
    })
    this.port.onmessage = (event) => this.host.handleMessage(
      event.data && event.data.type === 'initialize'
        ? { ...event.data, wasmModule: this.wasmModule }
        : event.data,
    )
  }

  process(inputs, outputs) {
    return this.host.process(inputs, outputs, currentFrame)
  }
}

registerProcessor('daw-portable-audio-core-processor-v2', DawPortableAudioCoreProcessor)
