// Disconnecting a node that is not connected to the target throws, and teardown must go on to the next node.
export const safeDisconnect = (node: AudioNode | null | undefined, target?: AudioNode) => {
  try {
    if (target) node?.disconnect(target)
    else node?.disconnect()
  } catch {}
}

// Chromium keeps a worklet node, its processor and its context until process() returns false, which every processor does
// once it is told to release.
export const releaseWorkletNode = (node: AudioNode & { port: MessagePort }) => {
  safeDisconnect(node)

  try { node.port.postMessage({ type: 'release', version: 1 }) } catch {}

  try { node.port.close() } catch {}
}
