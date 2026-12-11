import { copyFileSync, existsSync, readFileSync, renameSync } from 'fs'
import { rename } from 'fs/promises'
import { hashString, writeJson } from './fsx'
import { branchDir, checkoutDir, registryBackupPath, registryPath } from './paths'
import { branchKey, codeSource, pathIdentity, sameSource, sourceLabel } from './source-url'
import type { App, Branch, Manifest, Source } from './types'

interface RegistryFile {
  apps: App[]
  branches: Branch[]
}

/**
 * No registry yet is an empty one; an unreadable registry is not. Taken for empty, the next
 * write would lose every application and its approvals, and Storage would offer every
 * folder — shared models included — for deletion.
 */
function read(): RegistryFile {
  let text: string
  try {
    text = readFileSync(registryPath(), 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { apps: [], branches: [] }
    throw err
  }
  try {
    return parse(text)
  } catch (err) {
    throw new Error(
      `${registryPath()} is unreadable (${(err as Error).message}). It was left untouched, and nothing is ` +
        `deleted meanwhile: ${existsSync(registryBackupPath()) ? 'TryMyDev offers its previous version' : 'remove it to start over'}.`
    )
  }
}

function parse(text: string): RegistryFile {
  const file = JSON.parse(text) as Partial<RegistryFile>
  if (!Array.isArray(file.apps) || !Array.isArray(file.branches)) throw new Error('unexpected content')
  // Branches recorded before local clones came all from GitHub.
  for (const branch of file.branches as Array<{ kind?: string }>) branch.kind ??= 'github'
  return file as RegistryFile
}

/** Before each change, the registry as it was is kept: one step back if anything goes wrong. */
function write(file: RegistryFile): void {
  if (existsSync(registryPath())) copyFileSync(registryPath(), registryBackupPath())
  writeJson(registryPath(), file)
}

/** Why the registry cannot be read, or nothing when it can. */
export function problem(): Error | undefined {
  try {
    read()
    return undefined
  } catch (err) {
    return err as Error
  }
}

/** Whether a readable previous version is there to restore. */
export function backupReadable(): boolean {
  try {
    parse(readFileSync(registryBackupPath(), 'utf-8'))
    return true
  } catch {
    return false
  }
}

/** The previous version takes the place of an unreadable registry, which is kept beside it. */
export function restoreBackup(): string {
  const broken = `${registryPath()}.broken-${Date.now()}`
  if (existsSync(registryPath())) renameSync(registryPath(), broken)
  copyFileSync(registryBackupPath(), registryPath())
  read()
  return broken
}

export function apps(): App[] {
  return read().apps
}

export function branches(appId?: string): Branch[] {
  const all = read().branches
  return appId ? all.filter((b) => b.appId === appId) : all
}

export function getApp(appId: string): App {
  const app = read().apps.find((a) => a.id === appId)
  if (!app) throw new Error(`Unknown application: ${appId}`)
  return app
}

export function getBranch(key: string): Branch {
  const branch = read().branches.find((b) => b.key === key)
  if (!branch) throw new Error(`Unknown branch: ${key}`)
  return branch
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** One application per upstream repository, `owner/repo`: its forks and pull requests land under it. */
export function addApp(repo: string, manifest?: Manifest): App {
  const file = read()
  const id = slug(repo)
  // The id names a folder: "." or ".." would put the application beside the others.
  if (!/[a-z0-9]/.test(id)) throw new Error(`Not a repository: ${repo}`)
  const existing = file.apps.find((a) => a.id === id)
  if (existing) {
    // A newer manifest replaces the old one. Approvals follow content, so it is
    // reviewed again unless it is identical to one already approved.
    if (manifest) existing.manifest = manifest
    existing.repo ??= repo
    write(file)
    return existing
  }

  const app: App = {
    id,
    name: manifest?.name ?? repo.slice(repo.indexOf('/') + 1),
    repo,
    manifest,
    addedAt: new Date().toISOString()
  }
  write({ ...file, apps: [...file.apps, app] })
  return app
}

/** One application per clone with no GitHub remote, named after its folder. */
export function addLocalApp(path: string, name: string, manifest?: Manifest): App {
  const file = read()
  const id = `${slug(name) || 'local'}-${hashString(`local:${pathIdentity(path)}`).slice(0, 6)}`
  const existing = file.apps.find((a) => a.id === id)
  if (existing) {
    if (manifest) existing.manifest = manifest
    write(file)
    return existing
  }
  const app: App = { id, name: manifest?.name ?? name, manifest, addedAt: new Date().toISOString() }
  write({ ...file, apps: [...file.apps, app] })
  return app
}

/** The tester's folder for `id`, or back to the detected or default one without `path`. */
/** The manifest set for an application, by its developer or edited by the tester; undefined goes back to the others. */
/** The tester's manifest, or an agent's proposal (`by`): a tester's edit takes it over. */
export function setManifest(appId: string, manifest: Manifest | undefined, by?: 'agent'): void {
  const file = read()
  const app = file.apps.find((a) => a.id === appId)
  if (!app) throw new Error(`Unknown application: ${appId}`)
  if (manifest) app.manifest = manifest
  else delete app.manifest
  if (manifest && by) app.manifestBy = by
  else delete app.manifestBy
  write(file)
}

export function setFolder(appId: string, id: string, path: string | undefined): void {
  const file = read()
  const app = file.apps.find((a) => a.id === appId)
  if (!app) throw new Error(`Unknown application: ${appId}`)
  const folders = { ...app.folders }
  if (path) folders[id] = path
  else delete folders[id]
  if (Object.keys(folders).length > 0) app.folders = folders
  else delete app.folders
  write(file)
}

/**
 * A manifest runs without asking only on code from a repository it was approved for:
 * approving Modly once must not let a stranger's fork of it run unseen, even with the
 * very same commands. Branches and new commits of that repository need no new approval —
 * unless `install`, the digest of someone else's install files, differs from the approved one:
 * a fork approved for its `npm install` must not add a postinstall script the next commit.
 */
export function isApproved(app: App, manifestHash: string, src: Source, install?: string): boolean {
  const source = codeSource(src)
  if (app.approvals?.some((a) => a.hash === manifestHash && a.source === source && (install === undefined || a.install === install))) {
    return true
  }
  // Earlier versions recorded bare hashes, given for the upstream repository.
  return install === undefined && (app.approvedHashes?.includes(manifestHash) ?? false) && source === app.repo?.toLowerCase()
}

/** Whether this manifest was approved for this code with other install files. */
export function installChanged(app: App, manifestHash: string, src: Source, install: string): boolean {
  const source = codeSource(src)
  return app.approvals?.some((a) => a.hash === manifestHash && a.source === source && a.install !== install) ?? false
}

export function approveApp(appId: string, manifestHash: string, src: Source, commands?: string[], install?: string): void {
  const file = read()
  const app = file.apps.find((a) => a.id === appId)
  if (!app || isApproved(app, manifestHash, src, install)) return
  const source = codeSource(src)
  // The same manifest approved again for new install files replaces the older approval.
  const others = install === undefined ? (app.approvals ?? []) : (app.approvals ?? []).filter((a) => a.hash !== manifestHash || a.source !== source)
  app.approvals = [...others, { hash: manifestHash, source, ...(commands ? { commands } : {}), ...(install ? { install } : {}) }]
  write(file)
}

/** The commands of the last approval given to this code, when they were recorded. */
export function approvedCommands(app: App, src: Source): string[] | undefined {
  const source = codeSource(src)
  return app.approvals?.filter((a) => a.source === source && a.commands).at(-1)?.commands
}

/** A fork is the same application under another repository, not a new entry. */
export function addBranch(appId: string, src: Source): Branch {
  const file = read()
  // By source, not by key: a branch registered under an older key is the same branch.
  const existing = file.branches.find((b) => b.appId === appId && sameSource(b, src))
  if (existing) return existing

  const branch = { ...src, key: branchKey(appId, src), appId, addedAt: new Date().toISOString() } as Branch
  write({ ...file, branches: [...file.branches, branch] })
  return branch
}

export function removeBranch(key: string): void {
  const file = read()
  write({ ...file, branches: file.branches.filter((b) => b.key !== key) })
}

export function removeApp(appId: string): void {
  const file = read()
  write({
    apps: file.apps.filter((a) => a.id !== appId),
    branches: file.branches.filter((b) => b.appId !== appId)
  })
}

/**
 * Earlier versions spelled owner, repository and ref out in branch keys, and paths grew
 * past what Windows allows. Folders move to the short keys at startup; one still in use —
 * an application running from it — moves on a later start. Returns how many moved.
 */
export async function migrateKeys(
  onHold?: (folder: string, err: NodeJS.ErrnoException) => void
): Promise<number> {
  const file = read()
  let moved = 0
  for (const branch of file.branches) {
    const key = branchKey(branch.appId, branch)
    if (branch.key === key) continue
    const from = branchDir(branch.appId, branch.key)
    try {
      if (existsSync(from)) await rename(from, branchDir(branch.appId, key))
      // The sources may stay behind (another volume, a file held): downloaded again, never lost.
      const sources = checkoutDir(branch.appId, branch.key)
      if (existsSync(sources)) await rename(sources, checkoutDir(branch.appId, key)).catch(() => undefined)
      branch.key = key
      moved++
    } catch (err) {
      onHold?.(from, err as NodeJS.ErrnoException)
    }
  }
  if (moved > 0) write(file)
  return moved
}

export const label: (branch: Branch) => string = sourceLabel
