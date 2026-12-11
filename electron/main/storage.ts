import { existsSync, readFileSync } from 'fs'
import { mkdir, rename, statfs, writeFile } from 'fs/promises'
import { join } from 'path'
import { appLog } from './applog'
import { dedupeTree, readJson, readdir, removeTree, stat, sweepStore } from './fsx'
import { withLock } from './lock'
import {
  CACHE_TOOLS,
  appDir,
  appSharedDir,
  appsDir,
  branchDir,
  cacheDir,
  checkoutDir,
  checkoutsDir,
  dedupedMarker,
  formerCheckoutDir,
  filesStore,
  nodeCacheDir,
  nodeModulesStore,
  rootDir,
  shortDir,
  shortOwnerPath,
  shortRoot,
  statePath,
  storeDir,
  venvStore
} from './paths'
import * as registry from './registry'
import { refLabel } from './source-url'
import type { BranchState } from './types'

export interface UsageEntry {
  label: string
  path: string
  bytes: number
  /** True when nothing references it any more and it can be removed safely. */
  orphan: boolean
  /** Where it is shown: an application's name, Tools, Environments, Download caches or Leftovers. */
  group: string
  /** The application it belongs to, and the branch when it is one's folder. */
  appId?: string
  key?: string
}

export interface PruneOptions {
  /** Download caches too — only when nothing is installing from them. */
  caches?: boolean
}

/** Environment stores, with the lock their writers take. */
const STORES = [
  { dir: 'node-deps', lock: 'node-deps', kind: 'node', name: 'Node dependencies' },
  { dir: 'venvs', lock: 'venv', kind: 'python', name: 'Python environments' }
] as const

interface Leftover {
  label: string
  path: string
  appId: string
  /** Set for a branch folder; absent for a whole application. */
  key?: string
  /** The sources of a branch still registered, where versions before 2026-12-02 kept them. */
  former?: true
}

/** A branch whose application may still run from its folder: nothing of it is removed. */
function mayRun(appId: string, key: string): boolean {
  const state = readJson<BranchState>(statePath(appId, key), {})
  return state.running !== undefined
}

/**
 * `seen` holds the files with several names met so far: a checkout's node_modules is made of hard
 * links of the store's, and counts once — for whichever is measured first.
 */
async function sizeOf(path: string, seen?: Set<string>, exclusive = false): Promise<number> {
  let total = 0
  let entries
  try {
    entries = await readdir(path, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const child = join(path, entry.name)
    // Links point into the shared stores; counting them would report the same
    // gigabytes once per branch.
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) total += await sizeOf(child, seen, exclusive)
    else {
      try {
        // bigint: an NTFS file id does not fit a number.
        const info = await stat(child, { bigint: true })
        // Removing a file still linked elsewhere frees nothing.
        if (exclusive && info.nlink > 1n) continue
        if (seen && info.nlink > 1n) {
          const id = `${info.dev}:${info.ino}`
          if (seen.has(id)) continue
          seen.add(id)
        }
        total += Number(info.size)
      } catch {
        /* vanished mid-walk */
      }
    }
  }
  return total
}

/**
 * The environments branches use. A branch whose state cannot be read is listed apart: its
 * environments would look unused, and removing them costs a reinstall of gigabytes.
 */
function referencedKeys(): { node: Set<string>; python: Set<string>; unreadable: string[] } {
  const node = new Set<string>()
  const python = new Set<string>()
  const unreadable: string[] = []
  for (const branch of registry.branches()) {
    const path = statePath(branch.appId, branch.key)
    let state: BranchState = {}
    if (existsSync(path)) {
      try {
        state = JSON.parse(readFileSync(path, 'utf-8')) as BranchState
      } catch {
        unreadable.push(branch.key)
        continue
      }
    }
    if (state.nodeKey) node.add(state.nodeKey)
    if (state.pythonKey) python.add(state.pythonKey)
  }
  return { node, python, unreadable }
}

/** Where cleanups put what they remove: moved there in one rename, deleted afterwards. */
const trashDir = (): string => join(storeDir(), 'trash')

/** A download cache nothing was added to for this long is set aside when TryMyDev starts. */
export const CACHE_IDLE_MS = 14 * 24 * 60 * 60 * 1000

/** The latest change to a folder or the folders right inside it: where a tool adds to its cache. */
async function lastChange(dir: string): Promise<number> {
  let latest = (await stat(dir)).mtimeMs
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    try {
      latest = Math.max(latest, (await stat(join(dir, entry.name))).mtimeMs)
    } catch {
      /* vanished meanwhile */
    }
  }
  return latest
}

/**
 * Download caches idle for two weeks go to the trash in a single rename, before anything can
 * install: an install starting right after finds no cache, never half of one.
 */
export async function setIdleCachesAside(now = Date.now()): Promise<string[]> {
  const moved: string[] = []
  for (const tool of CACHE_TOOLS) {
    const dir = cacheDir(tool)
    if (!existsSync(dir)) continue
    try {
      if (now - (await lastChange(dir)) < CACHE_IDLE_MS) continue
      await mkdir(trashDir(), { recursive: true })
      await rename(dir, join(trashDir(), `${tool}-${now}`))
      moved.push(tool)
    } catch {
      /* held by a scanner or another program: the next start tries again */
    }
  }
  return moved
}

async function emptyTrash(): Promise<number> {
  let removed = 0
  for (const name of existsSync(trashDir()) ? await readdir(trashDir()) : []) {
    const path = join(trashDir(), name)
    const bytes = await sizeOf(path)
    try {
      await removeTree(path)
      removed += bytes
    } catch {
      /* still held: the next cleanup takes it */
    }
  }
  return removed
}

/** Room an install needs at least; below it, a start stops instead of filling the disk halfway. */
export const MIN_FREE_BYTES = 5 * 1024 ** 3

export async function ensureFreeSpace(path: string, needed = MIN_FREE_BYTES): Promise<void> {
  let free: number
  try {
    const disk = await statfs(path)
    free = disk.bavail * disk.bsize
  } catch {
    return // unknown on this system: nothing to go by
  }
  if (free >= needed) return
  const gb = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1)
  throw new Error(
    `Only ${gb(free)} GB are free on the disk holding ${path}, and installing needs at least ${gb(needed)} GB. ` +
      'Free some space: Storage shows what TryMyDev can remove.'
  )
}

/** Folders of applications and branches that are no longer registered. */
async function leftovers(): Promise<Leftover[]> {
  const apps = new Map(registry.apps().map((a) => [a.id, a]))
  const keys = new Set(registry.branches().map((b) => b.key))
  const found: Leftover[] = []

  // Short folders sit outside the profile, beside those of its other profiles and of
  // the tests: only one this profile claimed is ever its to remove.
  for (const name of existsSync(shortRoot()) ? await readdir(shortRoot()) : []) {
    const path = join(shortRoot(), name)
    const owner = readJson<{ root?: string; appId?: string }>(shortOwnerPath(path), {})
    // Four hex characters can be shared: a registered application whose short folder this is keeps it.
    const inUse = [...apps.keys()].some((id) => shortDir(id) === path)
    if (owner.root === rootDir() && owner.appId && !apps.has(owner.appId) && !inUse) {
      found.push({ label: `Removed application · ${owner.appId} · short-path folder`, path, appId: owner.appId })
    }
  }

  for (const id of existsSync(appsDir()) ? await readdir(appsDir()) : []) {
    const app = apps.get(id)
    if (!app) {
      found.push({ label: `Removed application · ${id}`, path: appDir(id), appId: id })
      continue
    }
    const base = join(appDir(id), 'branches')
    for (const key of existsSync(base) ? await readdir(base) : []) {
      if (!keys.has(key)) {
        found.push({ label: `${app.name} · removed branch ${key}`, path: branchDir(id, key), appId: id, key })
      } else if (existsSync(formerCheckoutDir(id, key)) && !mayRun(id, key)) {
        found.push({ label: `${app.name} · sources kept by an earlier version`, path: formerCheckoutDir(id, key), appId: id, key, former: true })
      }
    }
    // Sources of removed branches, in the short folder. `<key>.new` is a download under way.
    for (const name of existsSync(checkoutsDir(id)) ? await readdir(checkoutsDir(id)) : []) {
      if (keys.has(name.replace(/\.new$/, ''))) continue
      found.push({ label: `${app.name} · sources of removed branch ${name}`, path: join(checkoutsDir(id), name), appId: id, key: name })
    }
  }
  return found
}

function stillRegistered(leftover: Leftover): boolean {
  if (leftover.former) return mayRun(leftover.appId, leftover.key!)
  return leftover.key
    ? registry.branches().some((b) => b.key === leftover.key!.replace(/\.new$/, ''))
    : registry.apps().some((a) => a.id === leftover.appId)
}

/**
 * The Python runtime of earlier versions, which TryMyDev downloaded itself before uv
 * did. Environments built on it name it in their pyvenv.cfg; it stays while one does.
 */
function legacyPython(): { path: string; used: boolean } | undefined {
  const path = join(storeDir(), 'python')
  if (!existsSync(path)) return undefined
  const used = [...referencedKeys().python].some((key) => {
    try {
      return readFileSync(join(venvStore(key), 'pyvenv.cfg'), 'utf-8').includes(path)
    } catch {
      return false
    }
  })
  return { path, used }
}

/** What the tool occupies, and what part of it nothing needs any more. */
export async function usage(): Promise<UsageEntry[]> {
  const referenced = referencedKeys()
  const entries: UsageEntry[] = []
  // Environments first: what a branch shares with one is the environment's, not the branch's.
  const seen = new Set<string>()

  for (const store of STORES) {
    const base = join(storeDir(), store.dir)
    if (!existsSync(base)) continue
    for (const key of await readdir(base)) {
      entries.push({
        label: `${store.name} · ${key.slice(0, 8)}`,
        path: join(base, key),
        bytes: await sizeOf(join(base, key), seen),
        orphan: referenced.unreadable.length === 0 && !referenced[store.kind].has(key),
        group: 'Environments'
      })
    }
  }

  for (const app of registry.apps()) {
    const branchList = registry.branches(app.id)
    for (const branch of branchList) {
      entries.push({
        label: `${app.name} · ${refLabel(branch)}`,
        path: branchDir(app.id, branch.key),
        bytes: (await sizeOf(branchDir(app.id, branch.key), seen)) + (await sizeOf(checkoutDir(app.id, branch.key), seen)),
        orphan: false,
        group: app.name,
        appId: app.id,
        key: branch.key
      })
    }
    const shared = appSharedDir(app.id)
    if (existsSync(shared)) {
      entries.push({
        label: `${app.name} · shared data`,
        path: shared,
        bytes: await sizeOf(shared, seen),
        orphan: branchList.length === 0,
        group: app.name,
        appId: app.id
      })
    }
    const short = shortDir(app.id)
    if (existsSync(short)) {
      entries.push({
        label: `${app.name} · short-path folder`,
        path: short,
        bytes: await sizeOf(short, seen),
        orphan: branchList.length === 0,
        group: app.name,
        appId: app.id
      })
    }
  }

  for (const leftover of await leftovers()) {
    entries.push({
      label: leftover.label,
      path: leftover.path,
      bytes: await sizeOf(leftover.path, seen),
      orphan: true,
      group: 'Leftovers'
    })
  }

  // Nothing installed depends on a download cache: uv hardlinks what it installs.
  for (const tool of CACHE_TOOLS) {
    const dir = cacheDir(tool)
    if (existsSync(dir)) {
      entries.push({
        label: `Download cache · ${tool}`,
        path: dir,
        bytes: await sizeOf(dir, seen),
        orphan: true,
        group: 'Download caches'
      })
    }
  }

  if (existsSync(trashDir())) {
    entries.push({
      label: 'Being cleaned up',
      path: trashDir(),
      bytes: await sizeOf(trashDir(), seen),
      orphan: true,
      group: 'Leftovers'
    })
  }

  const legacy = legacyPython()
  if (legacy) {
    entries.push({
      label: 'Runtime · Python (earlier version)',
      path: legacy.path,
      bytes: await sizeOf(legacy.path, seen),
      orphan: !legacy.used,
      group: 'Tools'
    })
  }

  for (const kind of ['node', 'pythons', 'uv', 'java', 'android', 'scrcpy', 'flutter', 'git', 'osv-scanner'] as const) {
    const base = join(storeDir(), kind)
    if (!existsSync(base)) continue
    for (const entry of await readdir(base, { withFileTypes: true })) {
      // uv links "cpython-3.13" to the latest 3.13.x: counted once, under its real name.
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      entries.push({
        label: `Runtime · ${entry.name}`,
        path: join(base, entry.name),
        bytes: await sizeOf(join(base, entry.name), seen),
        orphan: false,
        group: 'Tools'
      })
    }
  }

  return entries.sort((a, b) => b.bytes - a.bytes)
}

/**
 * Removes the environments nothing points at any more, the folders of removed
 * applications and branches, and the trash. Runtimes are kept on purpose: they belong to
 * no application and the next one will want them. One prune runs at a time.
 */
export function prune(options: PruneOptions = {}): Promise<number> {
  return withLock('prune', async () => {
    let removed = 0

    const { unreadable } = referencedKeys()
    if (unreadable.length > 0) {
      appLog(`[storage] environments kept: the state of ${unreadable.join(', ')} is unreadable`)
    }
    for (const store of unreadable.length > 0 ? [] : STORES) {
      const base = join(storeDir(), store.dir)
      if (!existsSync(base)) continue
      for (const key of await readdir(base)) {
        // Decided under the writers' lock, on references read again: a job records
        // its keys before it touches the store.
        await withLock(`${store.lock}:${key}`, async () => {
          const referenced = referencedKeys()
          if (referenced.unreadable.length > 0 || referenced[store.kind].has(key)) return
          removed += await sizeOf(join(base, key), undefined, true)
          await removeTree(join(base, key))
        })
      }
    }

    for (const leftover of await leftovers()) {
      // Looked at again right before deleting: it may have been added back meanwhile.
      if (stillRegistered(leftover)) continue
      const bytes = await sizeOf(leftover.path)
      try {
        await removeTree(leftover.path)
        removed += bytes
      } catch {
        /* still held by a process being stopped — the next prune takes it */
      }
    }

    const legacy = legacyPython()
    if (legacy && !legacy.used) {
      removed += await sizeOf(legacy.path)
      await removeTree(legacy.path)
    }

    if (options.caches) {
      for (const tool of CACHE_TOOLS) {
        const dir = cacheDir(tool)
        if (!existsSync(dir)) continue
        removed += await sizeOf(dir)
        await removeTree(dir)
      }
    }
    removed += await emptyTrash()
    // Last: the trees removed above leave their shared files linked by nothing.
    if (existsSync(filesStore())) removed += await sweepStore(filesStore())
    return removed
  })
}

/**
 * Trees installed before files were shared are linked to `filesStore` once, at start, each under
 * the lock its writers take; a branch gets the shared files the next time its tree is copied.
 */
export async function dedupeStores(): Promise<number> {
  const base = join(storeDir(), 'node-deps')
  if (!existsSync(base)) return 0
  let saved = 0
  for (const key of await readdir(base)) {
    await withLock(`node-deps:${key}`, async () => {
      if (!existsSync(join(nodeCacheDir(key), '.installed')) || existsSync(dedupedMarker(key))) return
      saved += await dedupeTree(nodeModulesStore(key), filesStore())
      await writeFile(dedupedMarker(key), key, 'utf-8')
    })
  }
  return saved
}
