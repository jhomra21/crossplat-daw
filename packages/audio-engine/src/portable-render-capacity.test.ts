import { expect, test } from 'bun:test'
import { portableRenderBlockCapacity, portableRenderQuantumFrames, portableWasmMaxFramesPerBlock } from './portable-wasm-protocol'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))

const contextWith = (fields: Record<string, number | string | null>): BaseAudioContext => Object.assign(Object.create(null), fields)

test('a context that does not report a render quantum renders the 128-frame default', () => {
  expect(portableRenderBlockCapacity(contextWith({ sampleRate: 48_000 }))).toBe(128)
  expect(portableRenderQuantumFrames).toBe(128)
})

test('the capacity is the context render quantum, never below the default and never above the core maximum', () => {
  expect(portableRenderBlockCapacity(contextWith({ renderQuantumSize: 128 }))).toBe(128)
  expect(portableRenderBlockCapacity(contextWith({ renderQuantumSize: 512 }))).toBe(512)
  expect(portableRenderBlockCapacity(contextWith({ renderQuantumSize: 64 }))).toBe(128)
  expect(portableRenderBlockCapacity(contextWith({ renderQuantumSize: 1_000_000 }))).toBe(portableWasmMaxFramesPerBlock)
})

test('a malformed render quantum falls back to the default instead of sizing the core from it', () => {
  for (const renderQuantumSize of [0, -128, 12.5, Number.NaN, '512', null]) {
    expect(portableRenderBlockCapacity(contextWith({ renderQuantumSize }))).toBe(128)
  }
})

// A session created at the core's maximum pays for 8192-frame stage buffers (24 MiB of dirty pages) for a context that renders
// 128-frame quanta. Every caller sizes the session to the context it plays into.
test('no caller creates a portable playback session at the core maximum block size', async () => {
  const sources = [...new Bun.Glob('{src,tools,packages,apps}/**/*.{ts,tsx}').scanSync({ cwd: repoRoot })]
    .filter((path) => !path.includes('node_modules') && !path.includes('.test.') && !path.startsWith('tools/certification/'))

  const creators: string[] = []
  const oversized: string[] = []

  for (const path of sources) {
    const text = await Bun.file(repoRoot + path).text()

    for (const call of text.matchAll(/\.createPlaybackSession\(([^)]*)\)/g)) {
      creators.push(path)

      if (/\b8_?192\b|portableWasmMaxFramesPerBlock/.test(call[1])) oversized.push(path)
    }
  }

  expect(creators).toContain('src/lib/portable-playback-start.ts')
  expect(oversized).toEqual([])
})
