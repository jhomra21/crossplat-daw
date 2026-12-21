import { expect, test } from 'bun:test'
import { mkdir } from 'node:fs/promises'
import { build } from 'vite'
import solidPlugin from '@solidjs/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import { z } from 'zod'
import { agentBrowser } from '~/test-support/agent-browser'

const repositoryRoot = new URL('../../../', import.meta.url).pathname
const evidenceDirectory = `/tmp/project-duplicate/evidence-${crypto.randomUUID()}`

const buildFixture = async () => {
  const result = await build({
    root: repositoryRoot,
    configFile: false,
    logLevel: 'silent',
    plugins: [solidPlugin(), tailwindcss()],
    resolve: { alias: { '~': `${repositoryRoot}src` } },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.VITE_CONVEX_URL': '"https://fixture.convex.cloud"' },
    build: {
      write: false,
      minify: false,
      lib: { entry: new URL('./project-duplicate.browser-runtime.tsx', import.meta.url).pathname, formats: ['iife'], name: 'projectDuplicateFixture' },
    },
  })

  const output = Array.isArray(result) ? result[0] : result

  if (!output || !('output' in output)) throw new Error('Expected one fixture bundle.')
  const code = output.output.find((chunk) => chunk.type === 'chunk')?.code ?? ''
  const styles = output.output.flatMap((chunk) => (chunk.type === 'asset' && chunk.fileName.endsWith('.css') ? [String(chunk.source)] : []))

  return `<!doctype html><head><style>${styles.join('\n')}</style></head><body><script>window.addEventListener('error', (event) => { window.__fixtureError = event.message })</script><script>${code}</script>`
}

const rowsSchema = z.object({
  entities: z.array(z.object({ kind: z.string(), id: z.string(), value: z.unknown(), updatedAt: z.number() })),
  assets: z.array(z.object({ id: z.string(), storagePath: z.string(), contentHash: z.string().optional() }).passthrough()),
  projectState: z.array(z.object({ key: z.string(), value: z.unknown() }).passthrough()),
  syncState: z.array(z.unknown()),
  externalPluginArtifacts: z.array(z.object({ id: z.string(), ownerId: z.string(), payload: z.array(z.number()).nullable() }).passthrough()),
})

type Rows = z.infer<typeof rowsSchema>

const playableSchema = z.array(z.object({ id: z.string(), status: z.string(), hash: z.string().optional(), seconds: z.number().optional() }))

const namesSchema = z.array(z.object({ id: z.string(), name: z.string() }))

const seededSchema = z.object({ id: z.string(), drumsId: z.string(), keysId: z.string(), vstInstanceId: z.string() })

const buttonByText = (text: string) => `Array.from(document.querySelectorAll('button')).find((button) => button.textContent?.trim() === ${JSON.stringify(text)})`

// Everything that is not tied to the project's identity: rows must match field by field.
const comparable = (rows: Rows, sourceId: string, copyId: string) => JSON.parse(
  JSON.stringify({
    entities: rows.entities.filter((row) => row.kind !== 'external-plugin'),
    assets: rows.assets,
    projectState: rows.projectState.filter((row) => row.key !== 'control-project-metadata'),
  }).replaceAll(copyId, sourceId),
)

test('a project is duplicated from the dashboard card and from File > Save a Copy, with every row and asset byte, independent of the original', async () => {
  const directory = `${evidenceDirectory}/duplicate`
  await mkdir(directory, { recursive: true })
  const html = await buildFixture()
  await Bun.write(`${directory}/index.html`, html)
  // Only serves the built fixture so the page has an origin with OPFS; this is not the application dev server.
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(html, { headers: { 'Content-Type': 'text/html' } }) })
  const run = agentBrowser(`project-duplicate-${crypto.randomUUID()}`)

  const read = async <Schema extends z.ZodType>(schema: Schema, script: string) => (
    schema.parse(JSON.parse(await run('eval', `(async () => JSON.stringify(await ${script}))()`).then((out) => JSON.parse(out))))
  )

  const waitFor = (script: string) => run('wait', '--fn', script)

  await run('open', server.url.href)

  try {
    await waitFor('!!window.dup || !!window.__fixtureError')
    const seeded = await read(seededSchema, 'window.dup.seed()')
    const source = await read(rowsSchema, `window.dup.jsonRows(${JSON.stringify(seeded.id)})`)

    // Dashboard card: Duplicate sits next to Rename and Delete.
    await run('eval', 'window.dup.mountDashboard()')
    await waitFor(`!!${buttonByText('Duplicate')}`)
    await run('screenshot', `${directory}/dashboard-card.png`)
    await run('eval', `${buttonByText('Duplicate')}.click()`)
    await waitFor(`document.body.innerText.includes('Duplicate source Copy')`)

    let names = await read(namesSchema, 'window.dup.names()')
    const copy = names.find((project) => project.name === 'Duplicate source Copy')
    expect(copy).toBeDefined()
    const copyId = copy?.id ?? ''
    expect(copyId).not.toBe(seeded.id)

    const copied = await read(rowsSchema, `window.dup.jsonRows(${JSON.stringify(copyId)})`)
    expect(comparable(copied, seeded.id, copyId)).toEqual(comparable(source, seeded.id, copyId))

    // The VST3 processor row and its state artifact are the copy's own: new artifact id, same bytes, no shared id.
    expect(copied.externalPluginArtifacts).toHaveLength(1)
    expect(copied.externalPluginArtifacts[0]?.payload).toEqual(source.externalPluginArtifacts[0]?.payload ?? [])
    expect(copied.externalPluginArtifacts[0]?.id).not.toBe(source.externalPluginArtifacts[0]?.id ?? '')
    expect(copied.entities.filter((row) => row.kind === 'external-plugin')).toHaveLength(1)

    // Audio bytes decode in the copy and equal the original's.
    const sourcePlayable = await read(playableSchema, `window.dup.playable(${JSON.stringify(seeded.id)})`)
    const copyPlayable = await read(playableSchema, `window.dup.playable(${JSON.stringify(copyId)})`)
    expect(sourcePlayable).toHaveLength(3)
    expect(copyPlayable).toEqual(sourcePlayable)
    expect(copyPlayable.every((asset) => asset.status === 'ready')).toBe(true)

    // Editing the copy leaves the original untouched.
    await run('eval', `window.dup.editProject(${JSON.stringify(copyId)}, ${JSON.stringify(seeded.drumsId)})`)
    expect(await read(rowsSchema, `window.dup.jsonRows(${JSON.stringify(seeded.id)})`)).toEqual(source)

    // Deleting the original leaves the copy's assets playable and its rows complete.
    const editedCopy = await read(rowsSchema, `window.dup.jsonRows(${JSON.stringify(copyId)})`)
    await run('eval', `window.dup.deleteProject(${JSON.stringify(seeded.id)})`)
        expect(await read(playableSchema, `window.dup.playable(${JSON.stringify(copyId)})`)).toEqual(sourcePlayable)

    // The copy survives a reload.
    await run('open', server.url.href)
    await waitFor('!!window.dup || !!window.__fixtureError')
    names = await read(namesSchema, 'window.dup.names()')
    expect(names).toEqual([{ id: copyId, name: 'Duplicate source Copy' }])
    expect(await read(rowsSchema, `window.dup.jsonRows(${JSON.stringify(copyId)})`)).toEqual(editedCopy)
    expect(await read(playableSchema, `window.dup.playable(${JSON.stringify(copyId)})`)).toEqual(sourcePlayable)

    // File > Save a Copy: a second copy of the copy is named "<name> Copy", then numbered.
    await run('eval', `window.dup.mountFileMenu(${JSON.stringify(copyId)})`)

    const clickMenuItem = async (label: string) => {
      const snapshot = await run('snapshot', '-i')
      const ref = snapshot.match(new RegExp(`menuitem "${label}".*ref=(e\\d+)`))?.[1]

      if (!ref) throw new Error(`No "${label}" menu item in the page:\n${snapshot}`)
      await run('click', `@${ref}`)
    }

    await clickMenuItem('File')
    await run('screenshot', `${directory}/file-menu.png`)
    await clickMenuItem('Save a Copy\\.\\.\\.')
    await waitFor(`window.dup.calls.includes('project:duplicate')`)
    names = await read(namesSchema, 'window.dup.names()')
    expect(names.map((project) => project.name).sort()).toEqual(['Duplicate source Copy', 'Duplicate source Copy Copy'])
  } finally {
    await run('close').catch(() => '')
    await server.stop(true)
  }
}, 180_000)
