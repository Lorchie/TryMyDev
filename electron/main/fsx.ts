import { createHash } from 'crypto'
import * as fs from 'original-fs'
import { dirname, isAbsolute, join, relative } from 'path'

/**
 * Electron's own `fs` shows an .asar archive as a folder and keeps it open once read: a
 * recursive delete of a checkout holding Electron (`node_modules/electron/dist/resources/
 * default_app.asar`) never ended. Everything here goes through `original-fs`, the unpatched
 * module; the tests, run by Node, get `fs` under that name.
 */
const { createReadStream, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = fs
const { chmod, copyFile, cp, link, lstat, mkdir, readFile, readlink, realpath, rename, rm, symlink, unlink } = fs.promises
/** Unpatched, for whoever walks a tree that may hold an archive. */
export const { readdir, stat } = fs.promises

/**
 * What an antivirus scanning a file just written, or an indexer, answers for a moment.
 * The operation succeeds a little later; failing at once breaks installs on some machines only.
 */
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY'])
const RETRIES = 12

const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code

/** Small JSON reads and writes stay synchronous: they are always tiny. */
export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as T
  } catch {
    return fallback
  }
}

/**
 * Written beside the file, then renamed over it: a full disk or a crash halfway through
 * leaves the previous content whole instead of an empty file.
 */
export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2), 'utf-8')
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(temp, path)
        return
      } catch (err) {
        if (!BUSY.has(codeOf(err) ?? '') || attempt === RETRIES) throw err
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * attempt)
      }
    }
  } catch (err) {
    try {
      rmSync(temp, { force: true })
    } catch {
      /* the error that matters is the write's */
    }
    throw err
  }
}

/** A rename retried while another program still holds a file inside. */
/**
 * A hard link to a file an antivirus is scanning fails with a sharing violation for a moment.
 * Only that is retried: a volume refusing links refuses them every time, and fast.
 */
async function linkRetrying(target: string, path: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await link(target, path)
      return
    } catch (err) {
      if (codeOf(err) !== 'EBUSY' || attempt === RETRIES) throw err
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt))
    }
  }
}

export async function renameRetrying(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (err) {
      if (!BUSY.has(codeOf(err) ?? '') || attempt === RETRIES) throw err
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt))
    }
  }
}

export function hashString(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** Streamed so a large lockfile never blocks the UI thread. */
export async function sha256File(path: string, length = 16): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex').slice(0, length)
}

export async function fileDigest(path: string, algorithm: 'sha256' | 'sha1' = 'sha256'): Promise<string> {
  if (algorithm === 'sha256') return sha256File(path, 64)
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** Removes a path without ever following a link into the shared stores. */
export async function removePath(path: string): Promise<void> {
  let stat
  try {
    stat = await lstat(path)
  } catch {
    return
  }
  if (stat.isSymbolicLink()) {
    await unlink(path)
    return
  }
  await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

/**
 * Deletes a checkout, a branch or an application: every link inside is removed
 * first, so the recursive delete can never reach the shared stores behind them.
 */
export async function removeTree(path: string): Promise<void> {
  const stat = await lstat(path).catch(() => undefined)
  if (stat?.isDirectory()) await unlinkLinks(path)
  await removePath(path)
}

async function unlinkLinks(dir: string): Promise<void> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const child = join(dir, entry.name)
    if (entry.isSymbolicLink()) await unlink(child)
    else if (entry.isDirectory()) await unlinkLinks(child)
  }
}

/**
 * Points `link` at `target`. Junctions on Windows (no administrator rights needed),
 * plain directory symlinks elsewhere. Re-created when it points somewhere else.
 */
export async function linkDir(link: string, target: string): Promise<void> {
  await mkdir(target, { recursive: true })
  await mkdir(dirname(link), { recursive: true })

  // lstat, not existsSync: a dangling link — its store deleted, userData moved —
  // "does not exist", yet still stands in the way of the new one.
  if (await lstat(link).catch(() => undefined)) {
    try {
      if ((await realpath(link)) === (await realpath(target))) return
    } catch {
      /* dangling link — fall through and re-create it */
    }
    await removePath(link)
  }
  await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
}

/**
 * Copies a tree as hard links: no disk space, and the copy is a real directory — a junction
 * shows tools such as TypeScript the store's real path, outside the project. Links inside are
 * re-created; an absolute one pointing inside `fromRoot` (a workspace package) points inside `toRoot`.
 * Files fall back to a copy where hard links are refused (another volume, FAT).
 */
export async function hardlinkTree(from: string, to: string, fromRoot = dirname(from), toRoot = dirname(to)): Promise<void> {
  const walk = async (src: string, dst: string): Promise<void> => {
    await mkdir(dst, { recursive: true })
    const entries = await readdir(src, { withFileTypes: true })
    await Promise.all(
      entries.map(async (entry) => {
        const s = join(src, entry.name)
        const d = join(dst, entry.name)
        if (entry.isSymbolicLink()) {
          let target = await readlink(s)
          if (isAbsolute(target)) {
            const inside = relative(fromRoot, target)
            if (!inside.startsWith('..') && !isAbsolute(inside)) target = join(toRoot, inside)
          }
          const isDir = await stat(s).then((info) => info.isDirectory(), () => true)
          await symlink(target, d, process.platform === 'win32' && isDir ? 'junction' : undefined)
        } else if (entry.isDirectory()) {
          await walk(s, d)
        } else {
          await link(s, d).catch(() => copyFile(s, d))
        }
      })
    )
  }
  await walk(from, to)
}

/** Files hashed at once: enough to keep a disk busy without exhausting file handles. */
const DEDUPE_PARALLEL = 4
/**
 * Smaller files stay copies. Linking costs the same whatever the size — milliseconds on NTFS —
 * and in a node_modules tree 92 % of the files are under 16 KB yet hold 9 % of the disk it takes:
 * sharing them made a fresh install wait minutes for little.
 */
export const DEDUPE_MIN_BYTES = 16 * 1024
/** Read whole below this, streamed above. */
const DIGEST_IN_ONE_READ = 8 * 1024 ** 2

/** Every regular, non-empty file under `dir`; links are not followed. */
async function filesOf(dir: string): Promise<string[]> {
  const files: string[] = []
  const pending = [dir]
  while (pending.length > 0) {
    const current = pending.pop()!
    const entries = await readdir(current, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) pending.push(path)
      else if (entry.isFile()) files.push(path)
    }
  }
  return files
}

/**
 * Every library file of 16 KB or more once on the disk, whatever the project: a file met again, the same byte for
 * byte, becomes a hard link to the first one met, kept in `store` under its digest. Another
 * version of a library is another file, kept apart. A shared file a build changed in place no
 * longer matches its digest: it is set aside — the trees that changed it keep it — and the file
 * met now takes its place. Best effort: a file that cannot be linked (another volume, NTFS's 1,023
 * links, held open) stays a copy. Returns the bytes saved.
 */
export async function dedupeTree(dir: string, store: string): Promise<number> {
  const files = await filesOf(dir)
  const verified = new Set<string>()
  let saved = 0
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < files.length) {
      const file = files[next++]
      try {
        // Awaited first: `saved += await …` reads `saved` before the wait, and the workers overwrite each other.
        const bytes = await dedupeFile(file, store, verified)
        saved += bytes
      } catch {
        /* vanished, or held open: it stays as it is */
      }
    }
  }
  await Promise.all(Array.from({ length: DEDUPE_PARALLEL }, worker))
  return saved
}

const quickDigest = async (path: string, size: bigint): Promise<string> =>
  size < BigInt(DIGEST_IN_ONE_READ) ? createHash('sha256').update(await readFile(path)).digest('hex') : fileDigest(path)

async function dedupeFile(file: string, store: string, verified: Set<string>): Promise<number> {
  // bigint: an NTFS file id does not fit a number.
  const info = await lstat(file, { bigint: true })
  if (!info.isFile() || info.size < BigInt(DEDUPE_MIN_BYTES)) return 0
  const digest = await quickDigest(file, info.size)
  // The mode belongs to the file, not to the name: an executable is never shared with a plain copy.
  const name = process.platform !== 'win32' && (info.mode & 0o111n) !== 0n ? `${digest}-x` : digest
  const shared = join(store, digest.slice(0, 2), name)

  let existing = await lstat(shared, { bigint: true }).catch(() => undefined)
  if (existing && existing.ino === info.ino && existing.dev === info.dev) return 0
  if (existing && !verified.has(name)) {
    // Unreadable for a moment — an antivirus scanning it — is not changed: it stays, and so does this copy.
    const current = await quickDigest(shared, existing.size).catch(() => undefined)
    if (current === undefined) return 0
    if (current !== digest) {
      await unlink(shared)
      existing = undefined
    } else {
      verified.add(name)
    }
  }
  if (!existing) {
    await mkdir(dirname(shared), { recursive: true })
    try {
      await linkRetrying(file, shared)
      verified.add(name)
      return 0
    } catch (err) {
      if (codeOf(err) !== 'EEXIST') return 0
      // Another tree added it meanwhile: linked to that one below.
    }
  }

  const temp = `${file}.tmd-${process.pid}`
  await linkRetrying(shared, temp)
  try {
    // A file just written is often held a moment by an antivirus.
    await renameRetrying(temp, file)
  } catch {
    await unlink(temp).catch(() => undefined)
    return 0
  }
  return Number(info.size)
}

/** Removes the files of `store` no tree links to any more. Returns the bytes freed. */
export async function sweepStore(store: string): Promise<number> {
  let freed = 0
  for (const file of await filesOf(store)) {
    try {
      const info = await lstat(file, { bigint: true })
      if (info.nlink !== 1n) continue
      await unlink(file)
      freed += Number(info.size)
    } catch {
      /* linked again meanwhile, or held open */
    }
  }
  return freed
}

/** Move a directory, falling back to a copy when the stores sit on another volume. */
export async function moveDir(from: string, to: string): Promise<void> {
  await removePath(to)
  await mkdir(dirname(to), { recursive: true })
  try {
    await renameRetrying(from, to)
  } catch (err) {
    if (codeOf(err) !== 'EXDEV') throw err
    await cp(from, to, { recursive: true, verbatimSymlinks: true })
    await removePath(from)
  }
}

export async function writeExecutable(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf-8')
  if (process.platform !== 'win32') await chmod(path, 0o755)
}
