import path from "node:path"
import { canonicalVst3SearchPaths, createPluginCatalogStore } from "./plugin-catalog"
import { createVst3ScannerSupervisor } from "./vst3-scanner"

/** The plug-in catalog store with the scanner that fills it and the worker that trusts its entries. */
export const createPluginCatalogOwner = (options: {
  userData: string
  home: string
}) => {
  let scanner: ReturnType<typeof createVst3ScannerSupervisor> | undefined
  let workerPath: string | undefined

  const store = createPluginCatalogStore({ filePath: path.join(options.userData, "plugin-catalog-v1.json") })

  // Artifacts resolve beside the window load. Readers of scanner and workerPath wait for native startup first.
  const attachArtifacts = (artifacts: { scannerPath: string | undefined; workerPath: string | undefined }) => {
    workerPath = artifacts.workerPath
    scanner = artifacts.scannerPath ? createVst3ScannerSupervisor({
      platform: process.platform,
      arch: process.arch,
      scannerPath: artifacts.scannerPath,
    }) : undefined
  }

  const initialize = async () => {
    if (process.platform !== "darwin") return
    const activeScanner = scanner

    await store.initialize(
      canonicalVst3SearchPaths(options.home),
      activeScanner
        ? (entry, directories) => activeScanner.scan(entry, directories)
        : undefined,
    )
  }

  return {
    store,
    attachArtifacts,
    initialize,
    get scanner() { return scanner },
    get workerPath() { return workerPath },
  }
}
