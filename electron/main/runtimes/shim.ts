import { app } from 'electron'
import { existsSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import { writeExecutable } from '../fsx'
import { shimDir } from '../paths'
import { writeNodeHook } from './no-browser'

/**
 * npm lifecycle scripts shell out to `node`, `npm` and `npx`; electron-vite's bin
 * shims do too. The tester has none of them, so we write wrappers and put them
 * first on PATH.
 *
 * One directory per runtime, deliberately: two applications on different Node
 * versions would otherwise rewrite each other's `node` wrapper mid-build.
 */
export function npmCliPath(nodeBin?: string): string {
  // The npm shipped needs Node 20.17: an older runtime (node-sass 4 needs Node 14) runs the npm it came with.
  const major = Number(nodeBin?.match(/node-(\d+)\.\d+\.\d+-/)?.[1] ?? NaN)
  if (nodeBin && major < 20) {
    const own = process.platform === 'win32'
      ? join(dirname(nodeBin), 'node_modules', 'npm', 'bin', 'npm-cli.js')
      : join(dirname(nodeBin), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (existsSync(own)) return own
  }
  // Packaged, npm ships beside app.asar, copied as it is: the real Node that runs it
  // cannot read inside the archive, and packaging would scatter npm's bundled modules.
  const path = app.isPackaged
    ? join(process.resourcesPath, 'npm', 'bin', 'npm-cli.js')
    : join(app.getAppPath(), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  if (!existsSync(path)) throw new Error(`npm not found inside the application (${path}).`)
  return path
}

/** npm's own npx, which reads `-y` and `--package` itself — `npm exec --` takes them for a package. */
export function npxCliPath(nodeBin?: string): string {
  return join(dirname(npmCliPath(nodeBin)), 'npx-cli.js')
}

/**
 * Corepack's scripts (`pnpm.js`, `yarn.js`): they fetch the version a project's `packageManager`
 * names, checked against the registry's signatures. The Node runtime's own; Node 25 and later ship
 * without it, and get the one shipped beside npm.
 */
export function corepackDir(nodeBin: string): string | undefined {
  const own =
    process.platform === 'win32'
      ? join(dirname(nodeBin), 'node_modules', 'corepack', 'dist')
      : join(dirname(nodeBin), '..', 'lib', 'node_modules', 'corepack', 'dist')
  const shipped = app.isPackaged
    ? join(process.resourcesPath, 'corepack', 'dist')
    : join(app.getAppPath(), 'node_modules', 'corepack', 'dist')
  return [own, shipped].find((dir) => existsSync(join(dir, 'pnpm.js')))
}

/** The tools Corepack provides, as a script for the Node runtime to run. */
export const COREPACK_TOOLS = ['pnpm', 'pnpx', 'yarn'] as const

export async function ensureShims(runtimeId: string, nodeBin: string): Promise<string> {
  const dir = shimDir(runtimeId)
  const npmCli = npmCliPath(nodeBin)
  const corepack = corepackDir(nodeBin)

  if (process.platform === 'win32') {
    // cmd.exe reads a batch file in the OEM code page of the system (850, 437…), not in
    // UTF-8: a path written into one breaks as soon as the user name has an accent. The
    // paths arrive in variables instead — see buildEnv — which cmd.exe reads as they are.

    // Git for Windows puts a GNU tar on PATH that reads "C:\..." as a remote host
    // and refuses every absolute path; pin the bsdtar that ships with Windows.
    const winTar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    if (existsSync(winTar)) await write(join(dir, 'tar.cmd'), '@echo off\r\n"%SystemRoot%\\System32\\tar.exe" %*\r\n')

    await write(join(dir, 'node.cmd'), '@echo off\r\n"%TRYMYDEV_NODE%" %*\r\n')
    await write(join(dir, 'npm.cmd'), '@echo off\r\n"%TRYMYDEV_NODE%" "%TRYMYDEV_NPM_CLI%" %*\r\n')
    await write(join(dir, 'npx.cmd'), '@echo off\r\n"%TRYMYDEV_NODE%" "%TRYMYDEV_NPX_CLI%" %*\r\n')
    if (corepack) {
      for (const tool of COREPACK_TOOLS) {
        await write(join(dir, `${tool}.cmd`), `@echo off\r\n"%TRYMYDEV_NODE%" "%TRYMYDEV_COREPACK%\\${tool}.js" %*\r\n`)
      }
    }
  } else {
    await write(join(dir, 'node'), `#!/bin/sh\nexec "${nodeBin}" "$@"\n`)
    await write(join(dir, 'npm'), `#!/bin/sh\nexec "${nodeBin}" "${npmCli}" "$@"\n`)
    await write(join(dir, 'npx'), `#!/bin/sh\nexec "${nodeBin}" "${npxCliPath(nodeBin)}" "$@"\n`)
    if (corepack) {
      for (const tool of COREPACK_TOOLS) {
        await write(join(dir, tool), `#!/bin/sh\nexec "${nodeBin}" "${join(corepack, `${tool}.js`)}" "$@"\n`)
      }
    }
  }
  await writeNodeHook(dir)
  return dir
}

/**
 * Windows has no `python3`: its name opens the Microsoft Store's alias, which says "Python was not found" (nicegui's
 * `python3 extract_core_libraries.py`). A wrapper runs the branch's interpreter, named by `TRYMYDEV_PYTHON`.
 */
export async function ensurePythonShims(): Promise<string[]> {
  if (process.platform !== 'win32') return []
  const dir = shimDir('python')
  await write(join(dir, 'python3.cmd'), '@echo off\r\n"%TRYMYDEV_PYTHON%" %*\r\n')
  return [dir]
}

/** Rewrites only when the content changed — the launcher's own path moves on update. */
async function write(path: string, content: string): Promise<void> {
  try {
    if (existsSync(path) && readFileSync(path, 'utf-8') === content) return
  } catch {
    /* rewrite it */
  }
  await writeExecutable(path, content)
}
