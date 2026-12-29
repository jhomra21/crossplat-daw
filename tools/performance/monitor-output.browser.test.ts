import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { launch } from "./contract/launch"
import { evaluate } from "./profile/cdp"

// What reaches the speakers from the recording monitor and the metronome must be what the reference commit sends there,
// sample for sample, however the engine builds that path. Each scenario plays once through the engine of the reference
// commit and once through this checkout, each in a fresh browser with a real AudioContext.
// AGENT_BROWSER_EXECUTABLE_PATH=/Applications/Helium.app/Contents/MacOS/Helium bun --conditions=browser test tools/performance/monitor-output.browser.test.ts
// MONITOR_OUTPUT_SOURCE=<checkout> tests the engine of another checkout, for example one that is known to be wrong.
// Reverb is left out: on the reference commit a chain with an enabled reverb is silent.
const browser = Bun.env.AGENT_BROWSER_EXECUTABLE_PATH ?? "/Applications/Helium.app/Contents/MacOS/Helium"
const repository = path.resolve(import.meta.dir, "../..")
const candidate = Bun.env.MONITOR_OUTPUT_SOURCE ?? repository
const referenceCommit = "fc8302aa5"

// 54 dB below the test tone.
const tolerance = 0.001

// The path is up and silent before its tone starts on the audio clock, and stops after the tone has ended. So neither the
// time an effect takes to load nor a late timer moves a sample, and a tail that is cut differs from one that rings out.
const steady = ["effects", "send", "pre-fx send", "group", "master", "latency elsewhere", "automation", "metronome"] as const

// The tone already sounds when the path is built. Its effect turns it down by 36 dB, so sound that missed it stands out.
const starting = ["start track", "start group", "start return", "start master", "start metronome"] as const

const page = (root: string) => `
import { AUDIO_EFFECT_CONTRACTS, automationTargetKey } from ${JSON.stringify(path.join(root, "packages/shared/src/index.ts"))}
import { AudioEngine } from ${JSON.stringify(path.join(root, "packages/audio-engine/src/audio-engine.ts"))}

const RATE = 48000
const connect = AudioNode.prototype.connect
const disconnect = AudioNode.prototype.disconnect
const taps = new WeakMap()
// The tap follows every connection to the speakers, and every removal of one, from the first moment of the context.
AudioNode.prototype.connect = function (target, ...rest) {
  if (target instanceof AudioDestinationNode && taps.has(this.context)) connect.call(this, taps.get(this.context))
  return connect.call(this, target, ...rest)
}
AudioNode.prototype.disconnect = function (target, ...rest) {
  if (target instanceof AudioDestinationNode && taps.has(this.context)) disconnect.call(this, taps.get(this.context))
  return target === undefined ? disconnect.call(this) : disconnect.call(this, target, ...rest)
}
window.AudioContext = class extends window.AudioContext {
  constructor(options) { super(options); taps.set(this, new GainNode(this)) }
}

const recorder = "registerProcessor('output-recorder', class extends AudioWorkletProcessor { process(inputs) { const c = inputs[0][0]; this.port.postMessage({ frame: currentFrame, data: c ? c.slice() : new Float32Array(128) }); return true } })"
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const defaults = (kind) => AUDIO_EFFECT_CONTRACTS[kind].createDefaultParams()
const owned = (id, kind, state) => { const params = defaults(kind); return { id, kind, params: { ...params, state: { ...params.state, enabled: true, ...state } } } }
const quieter = (gainDb) => owned('gain', 'utility', { gainDb })
const echo = { id: 'echo', kind: 'delay', params: { ...defaults('delay'), enabled: true, syncLeft: false, timeLeftMs: 300, feedback: 0.5 } }
const track = (id, routing = {}) => ({ id, name: id, volume: 1, clips: [], ...routing })
const only = [track('a')]
const grouped = [track('a', { outputTargetId: 'g' }), track('g', { channelRole: 'group' })]
const sending = (tap, volume) => [track('a', { volume, sends: [{ targetId: 'r', amount: 0.5, tap }] }), track('r', { channelRole: 'return' })]

const scenarios = {
  'effects': { tracks: only, chains: { a: [quieter(-6), echo] } },
  'send': { tracks: sending('post-fader', 0.8), chains: { r: [echo] } },
  'pre-fx send': { tracks: sending('pre-fx', 0.8), chains: { a: [quieter(-12)], r: [echo] } },
  'group': { tracks: grouped, chains: { a: [quieter(-6)], g: [echo] } },
  'master': { tracks: only, chains: { a: [quieter(-6)] }, master: [echo] },
  'latency elsewhere': { tracks: [track('a'), track('b')], chains: { b: [owned('limiter', 'limiter', { lookaheadMs: 6 })] } },
  'automation': { tracks: only, chains: { a: [quieter(0), echo] }, automated: true },
  'metronome': { tracks: only, chains: {}, master: [quieter(-6), echo], metronome: true },
  'start track': { tracks: only, chains: { a: [quieter(-36)] } },
  'start group': { tracks: grouped, chains: { g: [quieter(-36)] } },
  // The fader is down, so only the return is heard.
  'start return': { tracks: sending('pre-fader', 0), chains: { r: [quieter(-36)] } },
  'start master': { tracks: only, chains: {}, master: [quieter(-36)] },
  'start metronome': { tracks: only, chains: {}, master: [quieter(-36)], metronome: true },
}

const target = { kind: 'track', trackId: 'a' }
const fade = {
  id: 'fade', projectId: 'project', target, targetKey: automationTargetKey(target, 'volume'), parameterId: 'volume', enabled: true, updatedAt: 1,
  points: [{ id: 'p0', timeSec: 0, value: 1, interpolation: 'linear' }, { id: 'p4', timeSec: 4, value: 0.2, interpolation: 'linear' }],
}

// The only place that knows how the recording runtime hands its input to the engine.
const monitor = (engine, source) => engine.mixer.connectRecordingMonitor('a', source)

window.record = async (name) => {
  const scenario = scenarios[name]
  const engine = new AudioEngine({ latencyHint: 'interactive', sampleRate: RATE })
  engine.ensureAudio()
  const context = engine.getAudioContext()
  if (context.sampleRate !== RATE) throw new Error('The output device does not run at 48 kHz.')
  await context.resume()
  await context.audioWorklet.addModule(URL.createObjectURL(new Blob([recorder], { type: 'text/javascript' })))
  const chunks = []
  const node = new AudioWorkletNode(context, 'output-recorder', { channelCount: 1, channelCountMode: 'explicit' })
  const silent = new GainNode(context, { gain: 0 })
  node.port.onmessage = (event) => chunks.push(event.data)
  connect.call(taps.get(context), node)
  connect.call(node, silent)
  connect.call(silent, context.destination)

  const reached = async (time) => { while (context.currentTime < time) await sleep(5) }
  engine.updateTrackGains(scenario.tracks)
  await Promise.all(Object.entries(scenario.chains).map(([id, chain]) => engine.setTrackFxInstances(id, chain)))
  if (scenario.master) await engine.setMasterFxInstances(scenario.master)
  await sleep(500)

  const input = new GainNode(context, { gain: 0.5 })
  let from
  let until

  if (name === 'start metronome') {
    from = context.currentTime
    engine.onTransportStart(0)
    // Shortly before the beat at 1 s.
    await reached(from + 0.97)
    engine.setMetronomeEnabled(true)
    until = from + 2.7
    await reached(until)
  } else if (name === 'metronome') {
    engine.setMetronomeEnabled(true)
    await sleep(1000)
    const start = context.currentTime
    engine.onTransportStart(0)
    // The beat at 0 is due the moment it is scheduled, so it starts a moment late. The one at 2 s is the last.
    from = start + 0.4
    until = start + 4.5
    await reached(start + 2.1)
    engine.setMetronomeEnabled(false)
    await reached(until)
  } else if (name.startsWith('start')) {
    const tone = new ConstantSourceNode(context)
    tone.connect(input)
    tone.start()
    from = context.currentTime
    monitor(engine, input)
    until = from + 1.5
    await reached(until)
  } else {
    const start = context.currentTime
    if (scenario.automated) {
      engine.onTransportStart(0)
      engine.setAutomationEnvelopes([fade])
      engine.scheduleAutomationFromPlayhead(0)
      await reached(start + 0.3)
    }
    const stop = monitor(engine, input)
    from = start + 1.5
    until = from + 3
    const tone = new OscillatorNode(context, { frequency: 440 })
    tone.connect(input)
    tone.start(from)
    tone.stop(from + 0.3)
    await reached(from + 0.45)
    stop()
    await reached(until)
  }
  // The last blocks are still on their way from the audio thread.
  await sleep(200)
  const first = Math.round(from * RATE)
  const samples = new Float32Array(Math.round((until - from) * RATE))
  let received = 0
  for (const { frame, data } of chunks) for (let index = 0; index < data.length; index += 1) {
    const position = frame + index - first
    if (position < 0 || position >= samples.length) continue
    samples[position] = data[index]
    received += 1
  }
  if (received !== samples.length) throw new Error('The recording has gaps: ' + received + ' of ' + samples.length + ' frames.')
  const faults = engine.getRuntimeSnapshot().workletFaultCount
  engine.close()
  const bytes = new Uint8Array(samples.buffer)
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 32768) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768))
  return { samples: btoa(binary), faults }
}
`

const recordingSchema = z.object({ samples: z.string(), faults: z.number() })

let directory = ""
const closers: Array<() => Promise<void>> = []

// The engine source of the reference commit, with the installed dependencies but its own workspace packages.
const checkOutReference = async (root: string) => {
  await mkdir(path.join(root, "node_modules/@daw-browser"), { recursive: true })
  const archive = Bun.spawn(["sh", "-c", `git archive ${referenceCommit} packages public | tar -x -C "$0"`, root], { cwd: repository, stderr: "pipe" })
  const [error, exitCode] = await Promise.all([new Response(archive.stderr).text(), archive.exited])

  if (exitCode !== 0 || error !== "") throw new Error(`Commit ${referenceCommit} could not be read: ${error}`)

  for (const name of await readdir(path.join(repository, "node_modules"))) {
    if (name !== "@daw-browser") await symlink(path.join(repository, "node_modules", name), path.join(root, "node_modules", name))
  }

  for (const name of await readdir(path.join(root, "packages"))) {
    await symlink(path.join(root, "packages", name), path.join(root, "node_modules/@daw-browser", name))
  }
}

const serve = async (label: string, root: string) => {
  const entry = path.join(directory, `${label}.ts`)
  await Bun.write(entry, page(root))
  const bundle = await Bun.build({ entrypoints: [entry], target: "browser", define: { "import.meta.env.BASE_URL": JSON.stringify("/") } })
  const script = await bundle.outputs[0]?.text()

  if (!script) throw new Error(`The ${label} engine could not be bundled.`)

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { pathname } = new URL(request.url)

      if (pathname === "/") return new Response('<!doctype html><script type="module" src="/page.js"></script>', { headers: { "content-type": "text/html" } })

      if (pathname === "/page.js") return new Response(script, { headers: { "content-type": "text/javascript" } })
      const asset = Bun.file(path.join(root, "public", pathname))

      return await asset.exists() ? new Response(asset) : new Response("Not found", { status: 404 })
    },
  })

  closers.push(() => server.stop(true))

  return server.url.toString()
}

const record = async (url: string, scenario: string) => {
  // A fresh browser, so that every effect is loaded for the first time.
  const launched = await launch({
    executable: browser,
    args: ["--remote-debugging-port=0", "--no-first-run", "--autoplay-policy=no-user-gesture-required", "--no-default-browser-check", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "about:blank"],
    env: process.env,
    profilePrefix: "dawmonitor-",
    profileArgument: (profile) => `--user-data-dir=${profile}`,
  })

  try {
    const cdp = await launched.attachPage("about:blank")
    await cdp.send("Page.enable")
    const loaded = new Promise((resolve) => { cdp.on("Page.loadEventFired", resolve) })
    await cdp.send("Page.navigate", { url })
    await loaded
    const { samples, faults } = recordingSchema.parse(await evaluate(cdp, `window.record(${JSON.stringify(scenario)})`))
    expect(faults).toBe(0)

    return new Float32Array(Uint8Array.fromBase64(samples).buffer)
  } finally {
    await launched.quit()
  }
}

const peak = (samples: Float32Array) => samples.reduce((top, value) => Math.max(top, Math.abs(value)), 0)

describe("the monitor and the metronome sound as on the reference commit", () => {
  let reference = ""
  let current = ""

  beforeAll(async () => {
    directory = await mkdtemp("/tmp/daw-monitor-output-")
    const root = path.join(directory, "reference")
    await checkOutReference(root)
    reference = await serve("reference", root)
    current = await serve("current", path.resolve(candidate))
  }, 60_000)

  afterAll(async () => {
    for (const close of closers) await close()
    await rm(directory, { recursive: true, force: true })
  })

  for (const scenario of steady) {
    test(scenario, async () => {
      const expected = await record(reference, scenario)
      const actual = await record(current, scenario)
      const difference = peak(expected.map((value, index) => value - (actual[index] ?? 0)))
      console.log(JSON.stringify({ scenario, referencePeak: peak(expected), currentPeak: peak(actual), largestDifference: difference }))

      expect(peak(expected), "the reference is silent").toBeGreaterThan(0.05)
      expect(actual.length).toBe(expected.length)
      expect(difference).toBeLessThan(tolerance)
    }, 60_000)
  }

  for (const scenario of starting) {
    test(scenario, async () => {
      const expected = peak(await record(reference, scenario))
      const recorded = await record(current, scenario)
      const firstSoundMs = recorded.findIndex((value) => Math.abs(value) > expected / 10) / 48
      console.log(JSON.stringify({ scenario, referencePeak: expected, currentPeak: peak(recorded), firstSoundMs }))

      expect(expected, "the reference is silent").toBeGreaterThan(0.002)
      expect(peak(recorded), "sound passed without its effect").toBeLessThan(expected * 1.05)
      // Heard at full level in the last 0.7 s, which holds one metronome beat.
      expect(peak(recorded.slice(-0.7 * 48_000))).toBeGreaterThan(expected * 0.95)
    }, 60_000)
  }
})
