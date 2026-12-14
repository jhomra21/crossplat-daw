import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { disposeSessionProfile, ensureTemplate, executableNeedingWarmProfile, sessionProfile, templateKey } from './warm-profile'

let root = ''

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'warm-profile-test-')) })

afterEach(() => rm(root, { recursive: true, force: true }))

const warmInto = (marker: string) => async (directory: string) => {
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'Local State'), marker)
}

test('concurrent warm-ups in one process share a single template and leave no scratch directory', async () => {
  const key = templateKey('/browser', '1')
  const warmed: string[] = []

  const slowWarm = (marker: string) => async (directory: string) => {
    warmed.push(marker)
    await warmInto(marker)(directory)
    await Bun.sleep(20)
  }

  const [first, second] = await Promise.all([ensureTemplate(root, key, slowWarm('a')), ensureTemplate(root, key, slowWarm('b'))])

  expect(first).toBe(second)
  expect(await readdir(root)).toEqual([key])
  expect(warmed).toHaveLength(1)
  expect(await readFile(join(first, 'Local State'), 'utf8')).toBe(warmed[0])
})

test('a losing racer discards its own warm-up and keeps the winner\'s template', async () => {
  const key = 'race'
  const winner = join(root, key)

  await ensureTemplate(root, 'other', warmInto('x'))
  // Publish the winner while the loser is still warming.

  const loser = ensureTemplate(root, key, async (directory) => {
    await warmInto('loser')(directory)
    await warmInto('winner')(winner)
  })

  expect(await loser).toBe(winner)
  expect(await readFile(join(winner, 'Local State'), 'utf8')).toBe('winner')
  expect((await readdir(root)).sort()).toEqual(['other', 'race'])
})

test('a failed warm-up leaves nothing behind and the next call warms again', async () => {
  const key = 'failing'

  await expect(ensureTemplate(root, key, async (directory) => {
    await warmInto('half')(directory)
    throw new Error('browser failed')
  })).rejects.toThrow('browser failed')
  expect(await readdir(root)).toEqual([])

  expect(await readFile(join(await ensureTemplate(root, key, warmInto('ok')), 'Local State'), 'utf8')).toBe('ok')
})

test('a browser update changes the template key, so the old template is not reused', () => {
  expect(templateKey('/Applications/Helium', '0.23.1.1')).not.toBe(templateKey('/Applications/Helium', '0.24.0.0'))
  expect(templateKey('/Applications/Helium', '1')).not.toBe(templateKey('/other/Helium', '1'))
  expect(templateKey('/Applications/Helium', '1')).toBe(templateKey('/Applications/Helium', '1'))
})

test('each session gets its own copy, and closing the session removes it', async () => {
  const template = await ensureTemplate(root, 'k', warmInto('t'))
  const a = await sessionProfile(root, 'session-a', async () => template)
  const b = await sessionProfile(root, 'session-b', async () => template)

  expect(a).not.toBe(b)
  expect(await readFile(join(a, 'Local State'), 'utf8')).toBe('t')
  expect(await sessionProfile(root, 'session-a', async () => template)).toBe(a)

  await writeFile(join(a, 'Local State'), 'changed')
  expect(await readFile(join(template, 'Local State'), 'utf8')).toBe('t')
  expect(await readFile(join(b, 'Local State'), 'utf8')).toBe('t')

  await disposeSessionProfile('session-a')
  await disposeSessionProfile('session-b')
  expect(await readdir(join(root, 'sessions'))).toEqual([])
})

test('an explicit profile, or no executable, means no warm profile', () => {
  expect(executableNeedingWarmProfile({ AGENT_BROWSER_EXECUTABLE_PATH: '/browser' })).toBe('/browser')
  expect(executableNeedingWarmProfile({ AGENT_BROWSER_EXECUTABLE_PATH: '/browser', AGENT_BROWSER_PROFILE: '/mine' })).toBeUndefined()
  expect(executableNeedingWarmProfile({})).toBeUndefined()
})
