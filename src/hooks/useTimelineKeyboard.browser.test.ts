import { expect, test } from 'bun:test'
import { mkdir, rm } from 'node:fs/promises'
import { z } from 'zod'
import { agentBrowser } from '~/test-support/agent-browser'

test('isolates portalled dialogs and preserves arrangement and native keyboard behavior', async () => {
  const directory = `/tmp/daw-keyboard-${crypto.randomUUID()}`
  const session = `daw-keyboard-${crypto.randomUUID()}`

  const browser = agentBrowser(session)

  await mkdir(directory, { recursive: true })

  try {
    const build = await Bun.build({
      entrypoints: [new URL('./useTimelineKeyboard.browser-runtime.ts', import.meta.url).pathname],
      target: 'browser',
      format: 'iife',
    })

    expect(build.success).toBe(true)
    const bundle = await build.outputs[0]!.text()
    await Bun.write(`${directory}/index.html`, `<!doctype html><body><script>window.runtimeError = ''; addEventListener('error', event => { window.runtimeError = event.message })</script><script>${bundle}</script>`)
    await browser('open', `file://${directory}/index.html`)
    await browser('wait', '--fn', '!!window.keyboardRegression || !!window.runtimeError')
    expect(JSON.parse(await browser('eval', 'window.runtimeError')), 'runtime should initialize without errors').toBe('')
    const scenarios = JSON.parse(await browser('eval', 'window.keyboardRegression.scenarios()'))
    const results = z.record(z.string(), z.boolean()).parse(scenarios)
    await Bun.write(`${directory}/scenarios.json`, JSON.stringify(results, null, 2))
    expect(Object.entries(results).filter(([, passed]) => !passed)).toEqual([])
    await browser('eval', 'document.querySelector("#arrangement").focus()')

    let range = z.object({ startSec: z.number(), endSec: z.number() }).parse(JSON.parse(await browser('eval', 'window.keyboardRegression.visibleRange()')))

    await browser('eval', 'window.keyboardRegression.midiKeyboardEnabled(true)')
    let octave = Number.parseInt(await browser('eval', 'window.keyboardRegression.octave()'), 10)
    await browser('eval', `window.keyboardRegression.send(document.querySelector("#arrangement"), { key: 'z', code: 'KeyZ' })`)
    expect(Number.parseInt(await browser('eval', 'window.keyboardRegression.octave()'), 10)).toBe(octave - 1)
    range = z.object({ startSec: z.number(), endSec: z.number() }).parse(JSON.parse(await browser('eval', 'window.keyboardRegression.visibleRange()')))
    expect(range.startSec).toBeCloseTo(0)
    expect(range.endSec).toBeCloseTo(30)
    octave = Number.parseInt(await browser('eval', 'window.keyboardRegression.octave()'), 10)
    await browser('eval', `window.keyboardRegression.send(document.querySelector("#arrangement"), { key: 'x', code: 'KeyX' })`)
    expect(Number.parseInt(await browser('eval', 'window.keyboardRegression.octave()'), 10)).toBe(octave + 1)
    range = z.object({ startSec: z.number(), endSec: z.number() }).parse(JSON.parse(await browser('eval', 'window.keyboardRegression.visibleRange()')))
    expect(range.startSec).toBeCloseTo(0)
    expect(range.endSec).toBeCloseTo(30)
    await browser('eval', 'window.keyboardRegression.midiKeyboardEnabled(false)')

    await browser('eval', `window.keyboardRegression.send(document.querySelector("#arrangement"), { key: 'z' })`)
    range = z.object({ startSec: z.number(), endSec: z.number() }).parse(JSON.parse(await browser('eval', 'window.keyboardRegression.visibleRange()')))
    expect(range.startSec).toBeCloseTo(10)
    expect(range.endSec).toBeCloseTo(14)
    await browser('eval', `window.keyboardRegression.setZoomSelection(12, 13); window.keyboardRegression.send(document.querySelector("#arrangement"), { key: 'z' })`)
    range = z.object({ startSec: z.number(), endSec: z.number() }).parse(JSON.parse(await browser('eval', 'window.keyboardRegression.visibleRange()')))
    expect(range.startSec).toBeGreaterThan(11)
    await browser('eval', `window.keyboardRegression.send(document.querySelector("#arrangement"), { key: 'x' })`)
    range = z.object({ startSec: z.number(), endSec: z.number() }).parse(JSON.parse(await browser('eval', 'window.keyboardRegression.visibleRange()')))
    expect(range.startSec).toBeCloseTo(10)
    expect(range.endSec).toBeCloseTo(14)
    await browser('eval', `window.keyboardRegression.send(document.querySelector("#arrangement"), { key: 'x' })`)
    range = z.object({ startSec: z.number(), endSec: z.number() }).parse(JSON.parse(await browser('eval', 'window.keyboardRegression.visibleRange()')))
    expect(range.startSec).toBeCloseTo(0)
    expect(range.endSec).toBeCloseTo(30)
    await browser('eval', 'window.keyboardRegression.setZoomSelection(10, 14)')

    for (const [key, action] of [['z', 'zoom-selection'], ['x', 'zoom-previous'], ['=', 'zoom-in'], ['+', 'zoom-in'], ['-', 'zoom-out'], ['_', 'zoom-out']]) {
      const previousDuration = range.endSec - range.startSec
      await browser('eval', 'window.keyboardRegression.calls.length = 0')
      const prevented = await browser('eval', `window.keyboardRegression.send(document.querySelector("#arrangement"), { key: ${JSON.stringify(key)} })`)
      expect(JSON.parse(prevented), `${key} should be handled by the arrangement`).toBe(true)
      expect(JSON.parse(await browser('eval', 'window.keyboardRegression.calls')), `${key} should invoke ${action}`).toEqual([action])

      range = z.object({ startSec: z.number(), endSec: z.number() }).parse(JSON.parse(await browser('eval', 'window.keyboardRegression.visibleRange()')))

      if (key === 'z') {
        expect(range.startSec).toBeCloseTo(10)
        expect(range.endSec).toBeCloseTo(14)
      } else if (key === 'x') {
        expect(range.startSec).toBeCloseTo(0)
        expect(range.endSec).toBeCloseTo(30)
      } else if (key === '=' || key === '+') {
        expect(range.endSec - range.startSec).toBeLessThan(previousDuration)
      } else {
        expect(range.endSec - range.startSec).toBeGreaterThan(previousDuration)
      }
    }

    const editableZoom = await browser('eval', `(() => { const input = document.createElement('input'); document.body.append(input); const prevented = window.keyboardRegression.send(input, { key: 'z' }); input.remove(); return prevented })()`)
    expect(JSON.parse(editableZoom), 'zoom keys should remain available to text inputs').toBe(false)

    for (const modifier of ['ctrlKey', 'metaKey']) {
      await browser('eval', 'window.keyboardRegression.calls.length = 0')
      const prevented = await browser('eval', `window.keyboardRegression.send(document.querySelector("#arrangement"), { key: 'z', ${modifier}: true })`)
      expect(JSON.parse(prevented), `modified Z should preserve the undo shortcut on ${modifier}`).toBe(true)
      expect(JSON.parse(await browser('eval', 'window.keyboardRegression.calls'))).toEqual(['undo'])
    }

    await browser('press', 'End')
    expect(JSON.parse(await browser('eval', 'window.keyboardRegression.playheadSec'))).toBe(12)
    await browser('press', 'Home')
    expect(JSON.parse(await browser('eval', 'window.keyboardRegression.playheadSec'))).toBe(0)
    await browser('eval', 'window.keyboardRegression.calls.length = 0')
    await browser('eval', 'window.keyboardRegression.open()')
    await browser('press', 'Space')
    expect(JSON.parse(await browser('eval', 'window.keyboardRegression.calls'))).toEqual(['modal-click'])
    await browser('screenshot', `${directory}/modal.png`)
    await browser('eval', 'window.keyboardRegression.close(); document.querySelector("#ordinary-button").focus(); window.keyboardRegression.calls.length = 0')
    await browser('press', 'Space')
    // Space is transport even with a button focused: the button must not also click.
    expect(JSON.parse(await browser('eval', 'window.keyboardRegression.calls'))).toEqual(['space'])
    // A rename field owns Space while the timeline's handler is installed.
    expect(JSON.parse(await browser('eval', 'window.keyboardRegression.renameInputSpace()'))).toEqual({ prevented: false, calls: [] })
    await browser('eval', 'window.keyboardRegression.dispose(); window.keyboardRegression.calls.length = 0; document.querySelector("#arrangement").focus()')
    await browser('press', 'Space')
    expect(JSON.parse(await browser('eval', 'window.keyboardRegression.calls'))).toEqual([])
    expect(JSON.parse(await browser('eval', 'document.querySelector("#arrangement").dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }))'))).toBe(true)
    expect(JSON.parse(await browser('eval', 'window.keyboardRegression.calls'))).toEqual([])
    console.log(`Keyboard regression artifacts: ${directory}`)
  } finally {
    await browser('close').catch(() => undefined)
    // Retain the small JSON/screenshot evidence, not the generated bundle.
    await rm(`${directory}/index.html`, { force: true })
  }
}, 60_000)
