import { expect, test } from "bun:test"

import { PortableWasmPlaybackSession } from "./wasm-audio-worklet-backend"
import { portableWasmProtocolVersion, type PortableWasmControlMessage, type PortableWasmStatusMessage } from "../portable-wasm-protocol"

const createSession = () => {
  const posts: { message: PortableWasmControlMessage; transfer: Transferable[] }[] = []
  let handler: ((event: MessageEvent<PortableWasmStatusMessage>) => void) | null = null

  const node: AudioWorkletNode = Object.assign(Object.create(null), {
    port: {
      get onmessage() { return handler },
      set onmessage(next: ((event: MessageEvent<PortableWasmStatusMessage>) => void) | null) { handler = next },
      postMessage(message: PortableWasmControlMessage, transfer: Transferable[] = []) {
        posts.push({ message, transfer })

        if (message.type === "write-asset-page") {
          handler?.(new MessageEvent("message", { data: { version: portableWasmProtocolVersion, type: "asset-page-written", requestId: message.requestId, generation: message.generation, assetId: message.assetId, pageIndex: message.pageIndex, result: "written" } }))
        }
      },
      close() {},
    },
    onprocessorerror: null,
    connect() {},
    disconnect() {},
  })

  return { posts, session: new PortableWasmPlaybackSession(node) }
}

// A page is decoded, written once and dropped by the caller, so the worklet takes its buffers instead of a structured-clone copy.
test("write-asset-page transfers the page planes to the worklet", async () => {
  const { posts, session } = createSession()
  const planes = [new Float32Array(16_384), new Float32Array(16_384)]
  const buffers = planes.map((plane) => plane.buffer)

  expect((await session.writeAssetPage("asset", 1, 0, 16_384, planes)).status).toBe("written")
  expect(posts[0]?.transfer).toEqual(buffers)
})

test("write-asset-page transfers a buffer shared by several planes once", async () => {
  const { posts, session } = createSession()
  const plane = new Float32Array(8)

  expect((await session.writeAssetPage("asset", 1, 0, 8, [plane, plane])).status).toBe("written")
  expect(posts[0]?.transfer).toHaveLength(1)
})
