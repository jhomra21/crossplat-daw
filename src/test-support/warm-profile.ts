import { createHash } from 'node:crypto'
import { rmSync } from 'node:fs'
import { cp, mkdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

// Helium reloads the page once, about a second after the first launch of a fresh profile (a bundled extension's
// first run), which fails any command in flight with "Inspected target navigated or closed". A profile that has
// launched once does not do it, so tests start from a copy of a warmed template.

// The browser that needs a warm profile: the caller chose an executable and did not choose a profile.
export const executableNeedingWarmProfile = (env: Record<string, string | undefined>) =>
  env.AGENT_BROWSER_PROFILE ? undefined : env.AGENT_BROWSER_EXECUTABLE_PATH || undefined

// A browser update changes the version, so the template is warmed again instead of carrying the old browser's state.
export const templateKey = (executable: string, version: string) =>
  createHash('sha256').update(executable).update('\0').update(version).digest('hex').slice(0, 16)

const templates = new Map<string, Promise<string>>()

// Warms into a private directory and renames it into place: the rename is atomic, so a concurrent worker either
// finds a complete template or loses the race, discards its own and uses the winner's.
export const ensureTemplate = (root: string, key: string, warm: (directory: string) => Promise<void>) => {
  const template = join(root, key)

  const pending = templates.get(template) ?? (async () => {
    if (await stat(template).then(() => true, () => false)) return template

    await mkdir(root, { recursive: true })
    const scratch = join(root, `${key}.warming-${crypto.randomUUID()}`)

    try {
      await warm(scratch)
      await rename(scratch, template).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error
      })
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }

    return template
  })()

  templates.set(template, pending)
  pending.catch(() => templates.delete(template))

  return pending
}

const copies = new Map<string, Promise<string>>()
const liveDirectories = new Set<string>()

// One private copy of the template per session: Chromium refuses two live instances on one profile directory.
// cp -c clones on APFS, so the copy costs no data.
export const sessionProfile = (root: string, session: string, template: () => Promise<string>) => {
  const existing = copies.get(session)

  if (existing) return existing

  const created = (async () => {
    const destination = join(root, 'sessions', session)

    await rm(destination, { recursive: true, force: true })
    await mkdir(join(root, 'sessions'), { recursive: true })

    const source = await template()

    if (process.platform === 'darwin') {
      const clone = Bun.spawn(['cp', '-cR', source, destination], { stderr: 'pipe' })

      if (await clone.exited !== 0) throw new Error(await new Response(clone.stderr).text())
    } else {
      await cp(source, destination, { recursive: true })
    }

    liveDirectories.add(destination)

    return destination
  })()

  copies.set(session, created)
  created.catch(() => copies.delete(session))

  return created
}

export const disposeSessionProfile = async (session: string) => {
  const created = copies.get(session)
  copies.delete(session)

  const destination = await created?.catch(() => undefined)

  if (!destination) return

  await rm(destination, { recursive: true, force: true })
  liveDirectories.delete(destination)
}

// A run that never closes its session (a crash, a failed assertion before the finally) would leak its copy.
process.on('exit', () => {
  for (const directory of liveDirectories) rmSync(directory, { recursive: true, force: true })
})
