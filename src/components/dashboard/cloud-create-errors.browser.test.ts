import tailwindcss from '@tailwindcss/vite'
import { expect, test } from 'bun:test'
import { build } from 'vite'
import solidPlugin from '@solidjs/vite-plugin'
import { agentBrowser } from '~/test-support/agent-browser'

const repositoryRoot = new URL('../../../', import.meta.url).pathname
const fixtureId = 'virtual:cloud-create-errors-fixture'

// The real move hook, move ports, Convex client and local project database run in the browser against a worker
// that cannot issue a Convex token (GET /api/convex-auth/token answers 500, as with CONVEX_AUTH_PRIVATE_JWK unset).
const source = `
import '~/index.css'
import { render } from '@solidjs/web'
import { createComponent } from 'solid-js'
import { useCloudMoveActions } from '~/hooks/useCloudMoveActions'
import { cloudMovePorts } from '~/lib/cloud-move/app-ports'
import { cloudMoveStateRow } from '~/lib/cloud-move/journal'
import { convexApi, convexClient } from '~/lib/convex'
import { createLocalProject, openLocalProjectDb } from '~/lib/local-project-db'
import CloudMoveDialog from '~/components/dashboard/cloud-move-dialog'
import CloudMoveBanner from '~/components/dashboard/cloud-move-banner'
let actions

window.fixture = {
  projectId: async () => {
    const stored = localStorage.getItem('projectId')
    if (stored) return stored
    const id = (await createLocalProject('Song')).id
    localStorage.setItem('projectId', id)
    return id
  },
  seedInterruptedMove: async (projectId) => {
    const db = await openLocalProjectDb(projectId)
    await db.put('syncState', cloudMoveStateRow({ cloudProjectId: 'cloud-1', phase: 0, startedAt: 1, name: 'Song' }, 1))
  },
  mountMove: (projectId) => {
    const host = document.createElement('div')
    document.body.append(host)
    render(() => {
      actions = useCloudMoveActions({ projectId: () => projectId, userId: () => 'user', navigateToRoom: () => {}, ports: cloudMovePorts })
      return [
        createComponent(CloudMoveBanner, { get cloudMove() { return actions.cloudMove() } }),
        createComponent(CloudMoveDialog, { get cloudMove() { return actions.cloudMove() } }),
      ]
    }, host)
  },
  callMutation: () => { void convexClient.mutation(convexApi.projects.finishImport, { projectId: 'p' }).catch(() => {}) },
  sent: () => window.__sent.map((message) => message.type),
  sentAuth: () => window.__sent.filter((message) => message.type === 'Authenticate').map((message) => message.value),
  openMove: () => actions.moveToCloud(),
  readOnly: () => actions.active(),
  journal: async (projectId) => (await cloudMovePorts.readJournal(projectId)).length,
  dialog: () => document.querySelector('[role=dialog]')?.textContent ?? '',
  page: () => document.body.innerText,
}
`

const buildPage = async () => {
  const result = await build({
    root: repositoryRoot,
    configFile: false,
    logLevel: 'silent',
    plugins: [
      solidPlugin(),
      tailwindcss(),
      {
        name: 'cloud-create-errors-fixture',
        enforce: 'pre',
        resolveId: (id) => (id.endsWith(fixtureId) ? `\0${fixtureId}.tsx` : undefined),
        load: (id) => (id === `\0${fixtureId}.tsx` ? source : undefined),
      },
    ],
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.VITE_CONVEX_URL': '"https://happy-animal-123.convex.cloud"' },
    resolve: { alias: { '~': `${repositoryRoot}src` } },
    build: { write: false, minify: false, lib: { entry: fixtureId, formats: ['iife'], name: 'cloudCreateErrorsFixture' } },
  })

  const output = Array.isArray(result) ? result[0] : result

  if (!output || !('output' in output)) throw new Error('Expected one fixture bundle.')

  const styles = output.output.flatMap((chunk) => (chunk.type === 'asset' && chunk.fileName.endsWith('.css') ? [String(chunk.source)] : []))

  return `<!doctype html><meta charset="utf-8"><style>${styles.join('\n')}</style><body><script>${output.output[0].code}</script>`
}

// Records what the Convex client sends: the sync protocol itself is not served, so a request is seen leaving, never answered.
const recordSocket = `window.__sent = []; window.WebSocket = class { constructor() { this.readyState = 0; setTimeout(() => { this.readyState = 1; this.onopen?.({}) }) } send(data) { window.__sent.push(JSON.parse(data)) } close() { this.readyState = 3 } }`

const startWorker = async () => {
  const page = (await buildPage()).replace('<body>', `<body><script>${recordSocket}</script>`)
  let tokenOk = false

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      const { pathname } = new URL(request.url)

      if (pathname === '/') return new Response(page, { headers: { 'content-type': 'text/html' } })

      if (pathname === '/api/convex-auth/token') return tokenOk ? Response.json({ token: 'token-2' }) : Response.json({ error: 'Failed to issue Convex auth token.' }, { status: 500 })

      return new Response('not found', { status: 404 })
    },
  })

  return { server, setTokenOk: () => { tokenOk = true } }
}

const open = async (name: string) => {
  const { server, setTokenOk } = await startWorker()
  const run = agentBrowser(`cloud-create-errors-${name}-${crypto.randomUUID()}`, { env: { AGENT_BROWSER_DEFAULT_TIMEOUT: '8000' }, timeoutMs: 60_000 })

  await run('open', `http://127.0.0.1:${server.port}/`)
  // The page reloads itself once within about two seconds of opening (cause not found); wait it out so mounted state is not lost.
  await run('wait', '--fn', 'performance.now() > 2500')
  await run('wait', '--fn', '!!window.fixture')

  const click = (label: string) => run('eval', `Array.from(document.querySelectorAll('button')).find((button) => button.textContent?.trim() === ${JSON.stringify(label)})?.click()`)
  const hasButton = async (label: string) => (await run('eval', `Array.from(document.querySelectorAll('button')).some((button) => button.textContent?.trim() === ${JSON.stringify(label)})`)).includes('true')
  const waitFor = (expression: string) => run('wait', '--fn', expression)
  const projectId = async () => JSON.parse(JSON.parse(await run('eval', 'window.fixture.projectId().then(JSON.stringify)')))

  return { run, setTokenOk, click, hasButton, waitFor, projectId, close: async () => { await run('close').catch(() => ''); await server.stop(true) } }
}

// The dialog and banner words for a failed token request; the exact wording is the product's, the cause must be named.
const tokenFailure = '/cloud sign-in/i.test(window.fixture.page())'

test('Move to cloud reports a failed token request with Retry and Cancel, and Cancel leaves the project editable', async () => {
  const { run, click, hasButton, waitFor, projectId, close } = await open('move')

  try {
    const id = await projectId()

    await run('eval', `window.fixture.mountMove(${JSON.stringify(id)})`)
    await run('eval', 'window.fixture.openMove()')
    await waitFor("document.querySelector('[role=dialog]')?.textContent?.includes('Samples are uploaded')")
    await click('Move to cloud')
    await waitFor(tokenFailure)

    expect(await run('eval', 'window.fixture.dialog()')).not.toContain('Creating the cloud project')
    expect(await hasButton('Retry')).toBe(true)
    expect(await hasButton('Cancel')).toBe(true)
    expect(await run('eval', 'window.fixture.readOnly()')).toContain('false')

    await click('Cancel')
    await waitFor("!document.querySelector('[role=dialog]')")
    expect(await run('eval', 'window.fixture.readOnly()')).toContain('false')
    expect(await run('eval', `window.fixture.journal(${JSON.stringify(id)})`)).toContain('0')
  } finally {
    await close()
  }
}, 60_000)

test('after a reload, Resume of an interrupted move reports the error instead of spinning', async () => {
  const { run, click, hasButton, waitFor, projectId, close } = await open('resume')

  try {
    const id = await projectId()

    await run('eval', `window.fixture.seedInterruptedMove(${JSON.stringify(id)})`)
    await run('reload')
    await run('wait', '--fn', '!!window.fixture')
    await run('eval', `window.fixture.mountMove(${JSON.stringify(id)})`)
    await waitFor("document.body.innerText.includes('Move to cloud was interrupted')")
    expect(await hasButton('Resume')).toBe(true)
    await click('Resume')
    await waitFor(tokenFailure)
    expect(await run('eval', 'window.fixture.page()')).not.toContain('Moving to cloud')
    expect(await hasButton('Cancel')).toBe(true)

    await click('Cancel')
    await waitFor("!document.body.innerText.includes('interrupted')")
    expect(await run('eval', 'window.fixture.readOnly()')).toContain('false')
  } finally {
    await close()
  }
}, 60_000)

test('after a failed sign-in, the next cloud request signs in again and is sent authenticated, without a reload', async () => {
  const { run, setTokenOk, close } = await open('recover')

  try {
    await run('wait', '--fn', "window.fixture.sent().includes('Connect')")
    expect(await run('eval', 'window.fixture.sentAuth().length')).toContain('0')

    setTokenOk()
    await run('eval', 'window.fixture.callMutation()')
    await run('wait', '--fn', "window.fixture.sent().includes('Mutation')")

    const sent = JSON.parse(JSON.parse(await run('eval', 'JSON.stringify(window.fixture.sent())')))

    expect(sent.indexOf('Authenticate')).toBeGreaterThan(-1)
    expect(sent.indexOf('Authenticate')).toBeLessThan(sent.indexOf('Mutation'))
    expect(await run('eval', 'window.fixture.sentAuth()')).toContain('token-2')
  } finally {
    await close()
  }
}, 60_000)
