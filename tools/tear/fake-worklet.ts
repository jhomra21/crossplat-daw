// Stands in for the browser audio boundary only: the AudioContext, the AudioWorklet message port and the artifact fetch.
// The rules it enforces are copied from the real worklet, cited as
//   worklet: public/audio-worklets/daw-portable-audio-core-host-v2.js
//   core:    native/audio-core/src/audio_core_assets.cpp and audio_core_sources.cpp
// Messages wait in one FIFO queue (one audio thread) until the model delivers them.
import {
  portableWasmPagedMaxChannels,
  portableWasmPagedPageFrames,
  portableWasmPagedPreparationCount,
  portableWasmPagedSlotCount,
  portableWasmProtocolVersion,
  type PortableWasmControlMessage,
  type PortableWasmPreparedSourceEvent,
  type PortableWasmSourceTable,
  type PortableWasmStatusMessage,
} from "@daw-browser/audio-engine/portable-wasm-protocol"
import { audioCoreWasmPagedAbiVersion } from "@daw-browser/audio-core-wasm"
import type { AudioCoreGraphSnapshot, AudioCoreSampleSourceEventDto } from "@daw-browser/audio-core-contract"

export const sampleRate = 48_000
export const reportFrames = sampleRate / 20

const manifestBytes = await Bun.file(new URL("../../public/audio-core/daw-audio-core.manifest.json", import.meta.url)).text()
const wasmBytes = await Bun.file(new URL("../../public/audio-core/daw-audio-core.wasm", import.meta.url)).arrayBuffer()
const wasmModule = await WebAssembly.compile(wasmBytes.slice(0))
const wasmDigest = await crypto.subtle.digest("SHA-256", wasmBytes.slice(0))
const realDigest = crypto.subtle.digest.bind(crypto.subtle)

type Source = { id: string; start: number; stop: number; offset: number; preparationId: number | undefined }

type Page = { pins: number; touched: number }

type Prepared =
  | { result: "missing-page"; firstMissingPage: number }
  | { result: "capacity-exceeded" }
  | { result: "prepared"; preparationId: number }

class Engine {
  onmessage: ((event: { data: PortableWasmStatusMessage }) => void) | null = null
  closed = false
  epoch = 0
  running = false
  frame = 0
  revision = 0
  graph: AudioCoreGraphSnapshot | undefined
  prepared: AudioCoreGraphSnapshot | undefined
  sources: Source[] = []
  private generation = 0
  private sequence = 0
  private readonly assets = new Map<string, { frameCount: number; retain: number }>()
  private readonly pages = new Map<string, Page>()
  private readonly preparations = new Map<number, { assetId: string; pages: string[] }>()
  private nextPreparationId = 1
  private touches = 0
  private publication: { requestId: number; revision: number; seam: number; sources: PortableWasmSourceTable | undefined } | undefined

  constructor(private readonly host: AudioHost) {}

  private post(message: PortableWasmStatusMessage) {
    this.onmessage?.({ data: message })
  }

  // core: daw_audio_core_prepare_paged_asset. Pages are pinned and restamped only when every one is resident.
  private prepare(assetId: string, offset: number, count: number): Prepared {
    const first = Math.floor(offset / portableWasmPagedPageFrames)
    const last = Math.floor((offset + count - 1) / portableWasmPagedPageFrames)
    const keys = Array.from({ length: last - first + 1 }, (_, index) => `${assetId}:${first + index}`)
    const missing = keys.findIndex((key) => !this.pages.has(key))

    if (missing >= 0) return { result: "missing-page", firstMissingPage: first + missing }

    if (this.preparations.size >= portableWasmPagedPreparationCount) return { result: "capacity-exceeded" }

    for (const key of keys) {
      const page = this.pages.get(key)

      if (page) {
        page.pins += 1
        page.touched = ++this.touches
      }
    }

    const id = this.nextPreparationId++
    this.preparations.set(id, { assetId, pages: keys })

    return { result: "prepared", preparationId: id }
  }

  // core: daw_audio_core_write_paged_asset_page and select_paged_page_slot. A duplicate write answers OK and
  // stamps the page anew; otherwise a free slot, else the least recently stamped unpinned page.
  private write(assetId: string, pageIndex: number): "written" | "capacity-exceeded" {
    const key = `${assetId}:${pageIndex}`

    const resident = this.pages.get(key)

    if (resident) {
      resident.touched = ++this.touches

      return "written"
    }

    if (this.pages.size >= portableWasmPagedSlotCount) {
      let oldest: [string, Page] | undefined

      for (const entry of this.pages) if (entry[1].pins === 0 && (!oldest || entry[1].touched < oldest[1].touched)) oldest = entry

      if (!oldest) return "capacity-exceeded"
      this.pages.delete(oldest[0])
    }

    this.pages.set(key, { pins: 0, touched: ++this.touches })

    return "written"
  }

  private inUse(preparationId: number) {
    return this.sources.some((source) => source.preparationId === preparationId && source.stop > this.frame)
  }

  private release(preparationId: number, generation: number): "released" | "stale-preparation" | "asset-in-use" {
    const preparation = this.preparations.get(preparationId)

    if (!preparation || generation !== this.generation) return "stale-preparation"

    if (this.inUse(preparationId)) return "asset-in-use"

    for (const key of preparation.pages) {
      const page = this.pages.get(key)

      if (page && page.pins > 0) page.pins -= 1
    }

    this.preparations.delete(preparationId)

    return "released"
  }

  // worklet: encodeSources (lines 2502-2537). One unknown preparation rejects the whole table.
  private encode(epoch: number, ordinary: readonly AudioCoreSampleSourceEventDto[], prepared: readonly PortableWasmPreparedSourceEvent[]): Source[] | null {
    const events = [
      ...ordinary.map((event) => ({ event, preparationId: undefined })),
      ...prepared.map((event) => ({ event, preparationId: event.preparationId })),
    ].sort((left, right) => left.event.sequence - right.event.sequence)

    if (epoch !== this.epoch || events.length > 256) return null
    let previous = 0

    for (const { event, preparationId } of events) {
      if (preparationId !== undefined && !this.preparations.has(preparationId)) {
        this.host.problems.push(`released-send: preparation ${preparationId} was sent after it was released`)

        return null
      }

      if (event.epoch !== epoch || event.sequence <= previous || event.stopFrame <= event.startFrame) return null
      previous = event.sequence
    }

    return events.map(({ event, preparationId }) => ({
      id: event.sourceNodeId,
      start: event.startFrame,
      stop: event.stopFrame,
      offset: event.sourceOffsetFrame,
      preparationId,
    }))
  }

  private publish(requestId: number, revision: number, sources: PortableWasmSourceTable | undefined) {
    const table = sources ? this.encode(sources.epoch, sources.ordinary, sources.prepared) : undefined
    const accepted = this.prepared?.revision === revision && table !== null

    if (accepted) {
      this.graph = this.prepared
      this.revision = revision

      if (table) this.sources = table
    }

    this.post({ version: portableWasmProtocolVersion, type: "graph-published", requestId, revision, result: accepted ? "published" : "rejected" })
  }

  receive(message: PortableWasmControlMessage) {
    const version = portableWasmProtocolVersion

    switch (message.type) {
      case "initialize":
        this.post({ version, type: "ready", revision: 1, pagedAbi: audioCoreWasmPagedAbiVersion, pagedPageFrames: portableWasmPagedPageFrames,
          pagedSlotCount: portableWasmPagedSlotCount, pagedMaxChannels: portableWasmPagedMaxChannels })

        return
      case "dispose":
        this.closed = true

        return
      case "prepare-graph":
        this.prepared = message.snapshot
        this.post({ version, type: "graph-prepared", requestId: message.requestId, revision: message.snapshot.revision, result: "prepared" })

        return
      // worklet: publish-graph (lines 584-623). A seam already passed, or a stopped transport, answers late.
      case "publish-graph":
        if (message.publicationFrame === undefined) this.publish(message.requestId, message.revision, message.sources)
        else if (!this.running || message.publicationFrame < this.frame) {
          this.post({ version, type: "graph-published", requestId: message.requestId, revision: message.revision, result: "late" })
        } else this.publication = { requestId: message.requestId, revision: message.revision, seam: message.publicationFrame, sources: message.sources }

        return
      case "cancel-publication":
        this.publication = undefined

        return
      // worklet: registerPagedAsset (lines 2255-2295). A newer generation drops everything.
      case "register-paged-asset": {
        if (message.generation > this.generation) {
          this.assets.clear()
          this.pages.clear()
          this.preparations.clear()
          this.generation = message.generation
        }

        const existing = this.assets.get(message.asset.assetId)

        if (existing) existing.retain += 1
        else this.assets.set(message.asset.assetId, { frameCount: message.asset.frameCount, retain: 1 })
        this.post({ version, type: "paged-asset-registered", requestId: message.requestId, generation: message.generation,
          assetId: message.asset.assetId, result: "registered", handle: { slot: 0, generation: message.generation } })

        return
      }

      case "write-asset-page":
        this.post({ version, type: "asset-page-written", requestId: message.requestId, generation: message.generation, assetId: message.assetId,
          pageIndex: message.pageIndex,
          result: message.generation !== this.generation ? "stale-generation"
            : !this.assets.has(message.assetId) ? "invalid-page" : this.write(message.assetId, message.pageIndex) })

        return
      case "prepare-asset-range": {
        const base: Pick<Extract<PortableWasmStatusMessage, { type: "asset-range-prepared" }>, "version" | "type" | "requestId" | "generation" | "assetId"> = { version, type: "asset-range-prepared", requestId: message.requestId, generation: message.generation, assetId: message.assetId }

        if (message.generation !== this.generation) this.post({ ...base, result: "stale-generation" })
        else if (!this.assets.has(message.assetId)) this.post({ ...base, result: "invalid-range" })
        else this.post({ ...base, ...this.prepare(message.assetId, message.sourceOffsetFrame, message.sourceFrameCount) })

        return
      }

      case "release-asset-preparation":
        this.post({ version, type: "asset-preparation-released", requestId: message.requestId, generation: message.generation,
          preparationId: message.preparationId, result: this.release(message.preparationId, message.generation) })

        return
      case "release-asset": {
        const asset = this.assets.get(message.assetId)
        const held = [...this.preparations.values()].some((preparation) => preparation.assetId === message.assetId)
        const result = !asset || message.generation !== this.generation ? "stale-generation" : asset.retain === 1 && held ? "asset-in-use" : "released"

        if (asset && result === "released" && --asset.retain === 0) this.assets.delete(message.assetId)
        this.post({ version, type: "asset-released", requestId: message.requestId, generation: message.generation, assetId: message.assetId, result })

        return
      }

      // worklet: transport (lines 833-858). A new epoch clears the core's sources.
      case "transport": {
        if (this.publication) {
          this.post({ version, type: "graph-published", requestId: this.publication.requestId, revision: this.publication.revision, result: "rejected" })
          this.publication = undefined
        }

        if (message.epoch < this.epoch) {
          this.post({ version, type: "transport-applied", requestId: message.requestId, epoch: message.epoch, result: "rejected" })

          return
        }

        if (message.epoch !== this.epoch) this.sources = []
        this.epoch = message.epoch
        this.running = message.running
        this.frame = message.frame
        this.post({ version, type: "transport-applied", requestId: message.requestId, epoch: message.epoch, result: "applied" })

        return
      }

      // worklet: installSchedule (lines 1857-1867).
      case "install-schedule": {
        const revision = message.schedule.revision
        const accepted = (revision === this.revision || revision === this.prepared?.revision) && message.schedule.transportEpoch === this.epoch

        this.post({ version, type: "schedule-installed", requestId: message.requestId, revision, epoch: message.schedule.transportEpoch,
          result: accepted ? "installed" : "rejected" })

        return
      }

      case "replace-sources": {
        const table = message.revision === this.revision ? this.encode(message.epoch, message.ordinary, message.prepared) : null

        if (table) this.sources = table
        this.post({ version, type: "sources-replaced", requestId: message.requestId, revision: message.revision, epoch: message.epoch,
          ...(table ? { result: "replaced" } : { result: "rejected", reason: "unspecified" }) })

        return
      }

      case "schedule-sources":
      case "schedule-prepared-sources": {
        const table = message.revision !== this.revision ? null : message.type === "schedule-sources"
          ? this.encode(message.epoch, message.events, [])
          : this.encode(message.epoch, [], message.events)

        if (table) this.sources = [...this.sources, ...table]

        if (message.type === "schedule-sources") {
          this.post({ version, type: "sources-scheduled", requestId: message.requestId, revision: message.revision, epoch: message.epoch,
            result: table ? "scheduled" : "rejected" })
        } else {
          this.post({ version, type: "prepared-sources-scheduled", requestId: message.requestId, revision: message.revision, epoch: message.epoch,
            result: table ? "scheduled" : "rejected" })
        }

        return
      }

      default:
        return
    }
  }

  // One worklet position report (cadence sampleRate / 20, worklet lines 3405-3425).
  report() {
    if (!this.running || this.closed) return
    this.frame += reportFrames

    if (this.publication && this.frame >= this.publication.seam) {
      const { requestId, revision, sources } = this.publication
      this.publication = undefined
      this.publish(requestId, revision, sources)
    }

    this.post({ version: portableWasmProtocolVersion, type: "transport-position", sessionId: 1, epoch: this.epoch,
      sequence: ++this.sequence, running: true, frame: this.frame })
  }
}

export class AudioHost {
  readonly problems: string[] = []
  readonly engines: Engine[] = []
  private readonly queue: { engine: Engine; message: PortableWasmControlMessage }[] = []

  get pending() {
    return this.queue.length
  }

  // The newest engine that was not disposed: the session the controller holds.
  get engine() {
    return this.engines.findLast((engine) => !engine.closed)
  }

  connect() {
    const engine = new Engine(this)
    this.engines.push(engine)

    return {
      get onmessage() {
        return engine.onmessage
      },
      set onmessage(listener) {
        engine.onmessage = listener
      },
      postMessage: (message: PortableWasmControlMessage) => {
        // A disposed node's port is closed: nothing posted to it is processed.
        if (message.type === "dispose") engine.closed = true
        else this.queue.push({ engine, message })
      },
      close: () => {},
    }
  }

  deliverOne() {
    const next = this.queue.shift()

    if (next && !next.engine.closed) next.engine.receive(next.message)
  }
}

class FakeAudioWorkletNode {
  readonly port
  onprocessorerror = null
  constructor(context: { host: AudioHost }) {
    this.port = context.host.connect()
  }
  connect() {}
  disconnect() {}
}

export const createAudioContext = (host: AudioHost): AudioContext => Object.assign(Object.create(null), {
  host,
  sampleRate,
  state: "running",
  destination: {},
  audioWorklet: { addModule: async () => undefined },
})

// Browser globals the real backend reaches for. Everything resolves in microtasks, so a trial is deterministic.
export const installBrowserAudioGlobals = () => {
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: class {} })
  Object.defineProperty(globalThis, "AudioWorkletNode", { configurable: true, value: FakeAudioWorkletNode })
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: async (input: string | URL) => ({
    ok: true,
    json: async () => JSON.parse(manifestBytes),
    arrayBuffer: async () => String(input).endsWith(".wasm") ? wasmBytes.slice(0) : new ArrayBuffer(0),
  }) })
  Object.defineProperty(WebAssembly, "compile", { configurable: true, value: async () => wasmModule })
  Object.defineProperty(crypto.subtle, "digest", { configurable: true, value: async (algorithm: string, data: ArrayBuffer) => data.byteLength === wasmBytes.byteLength ? wasmDigest.slice(0) : realDigest(algorithm, data) })
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: () => 1 })
  Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: () => {} })
  // The adoption seam leads by the measured round trip; wall time would differ between a run and its replay.
  Object.defineProperty(performance, "now", { configurable: true, value: () => 0 })
}
