import { expect, test } from 'bun:test'
import { mkdir, rm } from 'node:fs/promises'
import { build } from 'bun'
import { z } from 'zod'

// A fake AudioParam cannot show what a real one does with event times in the past (the spec clamps them to currentTime),
// so this renders the same session twice in Chromium: monitored from the start, and monitored 2 s later.
test('a track monitored late renders what a track monitored all along renders', async () => {
  const directory = `/tmp/daw-late-monitor-${crypto.randomUUID()}`
  const session = `late-monitor-${crypto.randomUUID()}`

  const browser = async (...args: string[]) => {
    const env = { ...process.env }
    delete env.AGENT_BROWSER_CDP
    delete env.AGENT_BROWSER_SESSION
    env.AGENT_BROWSER_ALLOW_FILE_ACCESS = '1'
    const child = Bun.spawn(['agent-browser', '--session', session, ...args], { env, stdout: 'pipe', stderr: 'pipe' })

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])

    if (exitCode !== 0) throw new Error(`agent-browser ${args[0]}: ${stderr || stdout}`)

    return stdout.trim()
  }

  await mkdir(directory, { recursive: true })

  try {
    const entry = `${directory}/fixture.ts`
    await Bun.write(entry, `import { automationTargetKey } from '${new URL('../../shared/src/index.ts', import.meta.url).pathname}'
import { AudioEngine } from '${new URL('./audio-engine.ts', import.meta.url).pathname}'
Object.assign(window, { AudioEngine, automationTargetKey })`)
    const bundle = await build({ entrypoints: [entry], target: 'browser', format: 'iife' })
    const script = await bundle.outputs[0]?.text()

    if (!script) throw new Error('Late monitor bundle is missing.')

    await Bun.write(`${directory}/index.html`, `<!doctype html><script>${script
      .replaceAll('import.meta.url', JSON.stringify(`file://${directory}/bundle.js`))
      .replaceAll('import.meta.env.BASE_URL', JSON.stringify('/'))}</script><script>
      const rate = 8000;
      const target = { kind: 'track', trackId: 'a' };
      const fade = {
        id: 'fade', projectId: 'project', target, parameterId: 'volume', enabled: true, updatedAt: 1,
        targetKey: window.automationTargetKey(target, 'volume'),
        points: [
          { id: 'p0', timeSec: 0, value: 1, interpolation: 'linear' },
          { id: 'p4', timeSec: 4, value: 0.2, interpolation: 'linear' },
        ],
      };
      const playing = (engine) => {
        engine.onTransportStart(0);
        engine.setAutomationEnvelopes([fade]);
        engine.scheduleAutomationFromPlayhead(0);
      };
      const scenarios = {
        playing: [[0, playing]],
        cancelledSchedule: [[0, playing], [1, (engine) => engine.cancelAutomationSchedules()]],
        heldThenCancelled: [
          [0, (engine) => { engine.setAutomationEnvelopes([fade]); engine.applyAutomationAtTimelineSec(2); }],
          [1, (engine) => engine.cancelAutomationSchedules()],
        ],
      };
      const render = async (steps, monitorAt) => {
        const context = new OfflineAudioContext(1, rate * 5, rate);
        window.AudioContext = function () { return context; };
        const engine = new window.AudioEngine();
        engine.ensureAudio();
        engine.updateTrackGains([{ id: 'a', name: 'a', volume: 0.7, clips: [] }]);
        const tone = context.createConstantSource();
        tone.offset.value = 1;
        tone.start();
        // The track output is tapped directly: the master route fades in from events an offline render does not wait for.
        const monitor = () => {
          engine.mixer.connectRecordingMonitor('a', tone);
          engine.mixer.getTrackOutput('a').connect(context.destination);
        };
        const at = new Map();
        for (const [time, step] of [...steps, [monitorAt, monitor]]) at.set(time, [...at.get(time) ?? [], step]);
        for (const step of monitorAt === 0 ? [monitor, ...steps.filter(([time]) => time === 0).map(([, step]) => step)] : at.get(0) ?? []) step(engine);
        at.delete(0);
        for (const [time, queued] of at) {
          context.suspend(time).then(() => { for (const step of queued) step(engine); context.resume(); });
        }
        const samples = (await context.startRendering()).getChannelData(0);
        return [2.5, 3, 3.5, 4.5].map((time) => samples[time * rate]);
      };
      window.renderScenarios = async () => {
        const results = {};
        for (const [name, steps] of Object.entries(scenarios)) {
          results[name] = { live: await render(steps, 0), late: await render(steps, 2) };
        }
        return results;
      };
    </script>`)
    await browser('open', `file://${directory}/index.html`)
    const samples = z.object({ live: z.array(z.number()), late: z.array(z.number()) })

    const results = z.object({ playing: samples, cancelledSchedule: samples, heldThenCancelled: samples })
      .parse(JSON.parse(await browser('eval', 'window.renderScenarios()')))

    console.log(JSON.stringify(results))

    for (const [name, { live, late }] of Object.entries(results)) {
      expect(Math.min(...live), `${name} is silent`).toBeGreaterThan(0.05)

      for (const [index, sample] of late.entries()) expect(sample, `${name} sample ${index}`).toBeCloseTo(live[index] ?? NaN, 3)
    }
  } finally {
    await browser('close').catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 60_000)
