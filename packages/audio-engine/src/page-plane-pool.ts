import { portableWasmPagedPageFrames } from './portable-wasm-protocol'

const pageBytes = portableWasmPagedPageFrames * Float32Array.BYTES_PER_ELEMENT

// Four stereo pages: reads overlap while a schedule is refreshed during a start or a seek.
const maximumSpareBuffers = 8

export type PagePlanePool = ReturnType<typeof createPagePlanePool>

// The buffers decoded pages travel to the worklet in and come back with. A page still at the worklet has left the page's
// memory, so a spare one is never in use; one that does not come back is replaced by the next read that finds none.
export const createPagePlanePool = () => {
  const spare: ArrayBuffer[] = []

  return {
    take: () => new Float32Array(spare.pop() ?? new ArrayBuffer(pageBytes)),
    give: (planes: readonly Float32Array[]) => {
      for (const buffer of new Set(planes.map((plane) => plane.buffer))) {
        if (!(buffer instanceof ArrayBuffer)) continue

        if (buffer.byteLength === pageBytes && spare.length < maximumSpareBuffers) spare.push(buffer)
        // Frees the memory now instead of at the next collection, which comes late for memory outside the JS heap. Safari
        // has it from 17.4.
        else if ('transfer' in buffer) buffer.transfer(0)
      }
    },
  }
}
