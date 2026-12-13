import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { disposeSessionProfile, ensureTemplate, executableNeedingWarmProfile, sessionProfile, templateKey } from './warm-profile'

type AgentBrowserOptions = {
  env?: Record<string, string>
  // One deadline per command so a hung page fails the run instead of hanging it.
  timeoutMs?: number
}

const profileRoot = join(tmpdir(), 'daw-agent-browser-profiles')

const run = async (session: string, args: string[], env: Record<string, string | undefined>, timeoutMs?: number) => {
  const child = Bun.spawn(['agent-browser', '--session', session, ...args], {
    env,
    signal: timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs),
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])

  if (await child.exited !== 0) throw new Error(stderr || stdout)

  return stdout.trim()
}

// Launches the browser on a fresh profile, opens a page and closes it again.
const warmProfile = (env: Record<string, string | undefined>) => async (directory: string) => {
  const session = `daw-warm-${crypto.randomUUID()}`
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('', { headers: { 'content-type': 'text/html' } }) })

  try {
    await run(session, ['--profile', directory, 'open', server.url.href], env, 60_000)
  } finally {
    await run(session, ['close'], env, 30_000).catch(() => undefined)
    await server.stop(true)
  }
}

const browserVersion = async (executable: string) => {
  const child = Bun.spawn([executable, '--version'], { stdout: 'pipe', stderr: 'ignore' })
  const version = (await new Response(child.stdout).text()).trim()

  if (await child.exited !== 0 || !version) throw new Error(`${executable} --version failed`)

  return version
}

// Runs agent-browser commands in one named session. AGENT_BROWSER_CDP and AGENT_BROWSER_SESSION are dropped so
// a developer's own browser session never leaks into a test. With an executable and no AGENT_BROWSER_PROFILE the
// session runs on its own copy of a warmed profile (see warm-profile.ts), removed when the session closes.
export const agentBrowser = (session: string, options: AgentBrowserOptions = {}) => async (...args: string[]) => {
  const { AGENT_BROWSER_CDP: _cdp, AGENT_BROWSER_SESSION: _session, ...inherited } = process.env
  const env = { ...inherited, ...options.env }
  const executable = executableNeedingWarmProfile(env)

  if (executable) {
    env.AGENT_BROWSER_PROFILE = await sessionProfile(profileRoot, session, async () =>
      ensureTemplate(profileRoot, templateKey(executable, await browserVersion(executable)), warmProfile({ ...inherited, AGENT_BROWSER_EXECUTABLE_PATH: executable })))
  }

  try {
    return await run(session, args, env, options.timeoutMs)
  } finally {
    if (args[0] === 'close') await disposeSessionProfile(session)
  }
}
