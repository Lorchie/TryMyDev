import { execFile } from 'child_process'
import { existsSync } from 'fs'
import { chmod, lstat, mkdir, readdir, unlink } from 'fs/promises'
import { delimiter, dirname, join } from 'path'
import { promisify } from 'util'
import * as tar from 'tar'
import { fileDigest, moveDir, removePath, renameRetrying } from '../fsx'
import { download, request } from '../network'
import { tmpDir } from '../paths'
import { PRODUCT } from '../types'
import type { BranchLog } from '../logger'

const execFileAsync = promisify(execFile)
const UA = { 'User-Agent': PRODUCT.name.toLowerCase() }

export interface FetchOptions {
  url: string
  /** Final directory. Filled atomically: either complete or absent. */
  dest: string
  /**
   * Expected sha256, or a URL serving it (a bare digest or "<digest>  <name>" lines). Google's
   * Android repository publishes sha1 only, from its own index over HTTPS: `algorithm` says so.
   */
  checksum: { url: string; file?: string } | { value: string; algorithm?: 'sha256' | 'sha1' }
  /** Leading path components to drop, like tar --strip-components. */
  strip?: number
  log: BranchLog
  onProgress?: (received: number, total: number) => void
}

/**
 * Downloads an archive, checks its digest, extracts it and only then puts it in
 * place. A runtime executed on the tester's machine is verified before it runs;
 * an interrupted download can never leave a half-extracted runtime behind.
 */
export async function fetchArchive(opts: FetchOptions): Promise<string> {
  const { url, dest, log } = opts
  await mkdir(tmpDir(), { recursive: true })

  const name = url.split('/').pop() ?? 'archive'
  const archive = join(tmpDir(), `${Date.now()}-${name}`)
  const staging = `${dest}.incoming`

  log.line(`[runtime] downloading ${url}`)
  try {
    await download(url, archive, {
      headers: UA,
      onProgress: opts.onProgress,
      accept: (res) => {
        if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}) — ${url}`)
      }
    })
    await verify(archive, name, opts.checksum, log)

    await removePath(staging)
    await mkdir(staging, { recursive: true })
    await extract(archive, staging, opts.strip ?? 0)
    await moveDir(staging, dest)
  } finally {
    await unlink(archive).catch(() => undefined)
  }
  return dest
}

/** A single program, verified the same way, at `dest`. */
export async function fetchFile(opts: Omit<FetchOptions, 'strip'>): Promise<string> {
  const { url, dest, log } = opts
  await mkdir(tmpDir(), { recursive: true })
  const name = url.split('/').pop() ?? 'file'
  const file = join(tmpDir(), `${Date.now()}-${name}`)

  log.line(`[runtime] downloading ${url}`)
  try {
    await download(url, file, {
      headers: UA,
      onProgress: opts.onProgress,
      accept: (res) => {
        if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}) — ${url}`)
      }
    })
    await verify(file, name, opts.checksum, log)
    await mkdir(dirname(dest), { recursive: true })
    await removePath(dest)
    await renameRetrying(file, dest)
    if (process.platform !== 'win32') await chmod(dest, 0o755)
  } finally {
    await unlink(file).catch(() => undefined)
  }
  return dest
}

/** Fails closed: a runtime whose digest cannot be checked is never run. */
async function verify(
  archive: string,
  name: string,
  checksum: FetchOptions['checksum'],
  log: BranchLog
): Promise<void> {
  let expected: string | undefined
  const algorithm = ('algorithm' in checksum && checksum.algorithm) || 'sha256'
  if ('value' in checksum) {
    expected = checksum.value
  } else {
    const res = await request(checksum.url, { headers: UA })
    if (!res.ok) throw new Error(`Checksum unavailable (HTTP ${res.status}) — ${checksum.url}`)
    const text = await res.text()
    const wanted = checksum.file ?? name
    const line = text.split(/\r?\n/).find((l) => l.trim().endsWith(wanted)) ?? text
    expected = line.trim().split(/\s+/)[0]
  }

  if (!expected || !(algorithm === 'sha1' ? /^[0-9a-f]{40}$/i : /^[0-9a-f]{64}$/i).test(expected)) {
    throw new Error(`Unreadable checksum for ${name} — the download was rejected.`)
  }
  const actual = await fileDigest(archive, algorithm)
  if (actual.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(
      `Checksum mismatch for ${name}.\nexpected ${expected}\ngot      ${actual}\n` +
        'The download was rejected.'
    )
  }
  log.line('[runtime] checksum verified')
}

export async function extract(archive: string, dest: string, strip: number): Promise<void> {
  if (!archive.endsWith('.zip')) return tar.x({ file: archive, cwd: dest, strip })
  const tool = zipTool(process.platform, onPath)
  if (tool.strips) {
    const args = ['-xf', archive, '-C', dest]
    if (strip > 0) args.splice(2, 0, `--strip-components=${strip}`)
    await execFileAsync(tool.file, args)
    return
  }
  // unzip cannot drop leading folders: it extracts beside the destination, and they are dropped after.
  const into = strip > 0 ? `${dest}.unzip` : dest
  try {
    if (strip > 0) {
      await removePath(into)
      await mkdir(into, { recursive: true })
    }
    await execFileAsync(tool.file, ['-q', '-o', archive, '-d', into])
    if (strip > 0) await stripInto(into, dest, strip)
  } finally {
    if (strip > 0) await removePath(into)
  }
}

/**
 * What reads a zip archive here. bsdtar ships with Windows 10+ and with macOS, pinned by path: Git for
 * Windows puts a GNU tar on PATH that reads "C:\…" as a remote host. Linux's tar is GNU tar, which reads
 * no zip archive at all: bsdtar when installed, else unzip. Both refuse entries climbing out with "..".
 */
export function zipTool(platform: NodeJS.Platform, find: (name: string) => string | undefined): { file: string; strips: boolean } {
  if (platform === 'win32') return { file: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), strips: true }
  if (platform === 'darwin') return { file: '/usr/bin/tar', strips: true }
  const bsdtar = find('bsdtar')
  if (bsdtar) return { file: bsdtar, strips: true }
  const unzip = find('unzip')
  if (unzip) return { file: unzip, strips: false }
  throw new Error(
    'Extracting a .zip archive needs bsdtar or unzip, and this computer has neither. Install one — ' +
      '`sudo apt install unzip` on Debian or Ubuntu, `sudo dnf install unzip` on Fedora — then start again.'
  )
}

function onPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir && existsSync(join(dir, name))) return join(dir, name)
  }
  return undefined
}

/** Moves what lies `strip` folders down in `from` into `to`, as tar --strip-components: files above are dropped. */
export async function stripInto(from: string, to: string, strip: number): Promise<void> {
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const path = join(from, entry.name)
    if (strip > 0) {
      if (entry.isDirectory()) await stripInto(path, to, strip - 1)
      continue
    }
    await mergeInto(path, join(to, entry.name))
  }
}

async function mergeInto(from: string, to: string): Promise<void> {
  const existing = await lstat(to).catch(() => undefined)
  if (existing?.isDirectory() && (await lstat(from)).isDirectory()) {
    for (const name of await readdir(from)) await mergeInto(join(from, name), join(to, name))
    return
  }
  if (existing) await removePath(to)
  await renameRetrying(from, to)
}

/** Finds an executable a few levels down, for archives whose shape is not fixed. */
export async function findBinary(dir: string, name: string): Promise<string | undefined> {
  const direct = join(dir, name)
  if (existsSync(direct)) return direct

  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const nested = join(dir, entry.name, name)
    if (existsSync(nested)) return nested
  }
  return undefined
}
