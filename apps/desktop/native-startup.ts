import type { IpcMain } from "electron"

type HandleListener = Parameters<IpcMain["handle"]>[1]

type OnListener = Parameters<IpcMain["on"]>[1]

/** The IPC surface native-backed registrations use. Their requests wait for native startup instead of failing. */
export type GatedIpc = {
  handle: (channel: string, listener: HandleListener) => void
  on: (channel: string, listener: OnListener) => void
}

/** Native startup runs beside the window load. The helper chain and the artifact chain are independent. */
export const startNativeServices = (steps: {
  helper: () => Promise<void>
  recordingSpool: () => Promise<void>
  controlSocket: () => Promise<void>
  artifacts: () => Promise<void>
  catalog: () => Promise<void>
}) => Promise.all([
  steps.helper().then(() => Promise.all([steps.recordingSpool(), steps.controlSocket()])),
  steps.artifacts().then(steps.catalog),
]).then(() => undefined)

export const gateListener = <Args extends unknown[], Result>(
  ready: Promise<void>,
  listener: (...args: Args) => Result,
) => async (...args: Args) => {
  await ready

  return listener(...args)
}

export const gateIpc = (ipcMain: IpcMain, ready: Promise<void>): GatedIpc => ({
  handle: (channel, listener) => { ipcMain.handle(channel, gateListener(ready, listener)) },
  // A failed startup already quits the app; swallowing it here avoids a second report per message.
  on: (channel, listener) => {
    ipcMain.on(channel, (...args) => { void ready.then(() => listener(...args), () => undefined) })
  },
})
