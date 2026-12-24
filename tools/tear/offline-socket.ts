// ~/lib/convex opens a websocket as it loads, and a deployment that refuses it kills the process. Local projects never
// talk to the cloud, so the network boundary gets a socket that never connects. Import this first.
class OfflineWebSocket {
  close() {}
  send() {}
}

Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: OfflineWebSocket })
