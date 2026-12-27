import { app as electronApp, BrowserWindow } from 'electron'
import { spawn, type ChildProcess } from 'child_process'
import { closeSync, existsSync, openSync, readFileSync, readSync, rmSync, statSync } from 'fs'
import { mkdir } from 'fs/promises'
import { createConnection, createServer } from 'net'
import { networkInterfaces } from 'os'
import { basename, join, relative } from 'path'
import { AgentTarget, type AgentLinkInfo } from '../overlay/agent'
import { attachOverlay, type OverlayOptions } from '../overlay/attach'
import { machineContext, redactText } from '../overlay/redact'
import type { ReportSource } from '../overlay/report'
import { rememberPull } from '../overlay/pull'
import { Journal, watchContents } from '../overlay/journal'
import { readRelaunch, RELAUNCH_FILE } from '../overlay/relaunch'
import { AndroidDriver, launchAndroid, findApk, stillRunning, stopAndroid, type AndroidLaunch } from './android'
import { Driver, type AppDriver } from './drive'
import { folderPaths, missingChosen, resolveFolders } from './folders'
import { startDir, startFor } from './manifest'
import { fetchPull } from './github'
import { writeJson } from './fsx'
import {
  appShared,
  appSharedDir,
  branchDataDir,
  branchDir,
  appIcon,
  checkoutDir,
  overlayFiles,
  overlaySettingsPath,
  pullPath,
  rootDir,
  shortDir,
  shortOwnerPath
} from './paths'
import { localChannel, pipeChannel } from './link'
import { refLabel, sourceLabel } from './source-url'
import { preferences } from './settings'
import {
  abortable,
  buildEnv,
  capture,
  isAlive,
  killTree,
  processImage,
  processStartTime,
  startProcess,
  type RunContext,
  type Toolchain
} from './proc'
import { branchSession, confine } from './security'
import { removeOwnLoginItems } from './login-items'
import { placeSeeds } from './seed'
import { type BranchLog, stripAnsi } from './logger'
import type { App, Branch, BranchState, Manifest } from './types'

interface Running {
  /** Absent for an application taken back after TryMyDev restarted. */
  child?: ChildProcess
  pid: number
  window?: BrowserWindow
  /** Stopped on purpose: a forced kill exits non-zero, and that is no crash. */
  stopped?: boolean
  /** How an agent drives it, when agent access was on at its start. */
  driver?: AppDriver
  /** Ends what is not a process of this computer: an application on an Android device. */
  onStop?: () => void
  /** Called once its process is gone. */
  gone?: Array<() => void>
  /** Why TryMyDev stopped it: its main script threw while loading. */
  failure?: string
}

const running = new Map<string, Running>()

function forget(key: string): void {
  const entry = running.get(key)
  running.delete(key)
  for (const done of entry?.gone ?? []) done()
  // What the application registered to start with Windows goes with it.
  if (entry) void removeOwnLoginItems()
}

export function isRunning(key: string): boolean {
  return running.has(key)
}

/** Absent for an application started without agent access, or taken back after a restart. */
export function driver(key: string): AppDriver | undefined {
  return running.get(key)?.driver
}

/**
 * A stopped application keeps its entry until its process is gone: a start asked meanwhile —
 * Stop then Run, or an agent's stop_branch then start_branch — waits for it instead of taking
 * it for running.
 */
export function untilStopped(key: string, ms = 15_000): Promise<void> {
  const entry = running.get(key)
  if (!entry?.stopped) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    ;(entry.gone ??= []).push(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

export function stop(key: string): void {
  const entry = running.get(key)
  if (!entry) return
  entry.stopped = true
  closeWindow(entry.window)
  if (entry.onStop) entry.onStop()
  else killTree(entry.child ?? entry.pid)
}

/**
 * What a bug report says of the branch. A local clone is a folder of the tester's, named by its
 * path: masked like the rest of the report — their user folder and the computer's name.
 */
export function reportSource(branch: Branch, state: BranchState, log: BranchLog): ReportSource {
  return {
    source: redactText(sourceLabel(branch), machineContext()),
    commit: state.builtSha ?? state.sha,
    log: log.path,
    ...(branch.kind === 'github' && branch.pr ? { pull: pullPath(branch.appId, branch.key) } : {})
  }
}

export interface LaunchResult {
  url?: string
  /** How to find a detached application again once TryMyDev has restarted. */
  detached?: BranchState['running']
  /** The Android device it runs on. */
  device?: string
}

/**
 * A pull request added before its text was kept has none: read once at its next start, so the
 * overlay shows it. One GitHub call, never repeated once the file exists; a failure starts anyway.
 */
async function pullTextOnce(app: App, branch: Branch, log: BranchLog, signal: AbortSignal): Promise<void> {
  if (branch.kind !== 'github' || !branch.pr || !app.repo) return
  const path = pullPath(app.id, branch.key)
  if (existsSync(path)) return
  try {
    const text = await abortable(fetchPull(app.repo, branch.pr), signal)
    rememberPull(path, text)
  } catch (err) {
    if (signal.aborted) throw err
    log.line(`[pull] description not read: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export async function launch(
  app: App,
  branch: Branch,
  manifest: Manifest,
  state: BranchState,
  toolchain: Toolchain,
  log: BranchLog,
  signal: AbortSignal,
  /** `reason` says how it ended when an exit code does not: an Android application's crash. */
  onExit: (code: number | null, reason?: string) => void,
  say: (message: string) => void = () => undefined
): Promise<LaunchResult> {
  signal.throwIfAborted()
  const checkout = checkoutDir(app.id, branch.key)
  const data = branchDataDir(app.id, branch.key)
  await mkdir(data, { recursive: true })
  const short = shortDir(app.id)
  const folders = await resolveFolders(app, manifest)
  for (const folder of folders) log.line(`[folders] ${folder.label}: ${folder.path} (${folder.source})`)
  const missing = missingChosen(folders)
  if (missing) {
    throw new Error(
      `The ${missing.label} folder you chose, ${missing.path}, is not there — on a drive not connected, an ` +
        `application uninstalled, or moved. Connect it, or switch it in ${app.name}'s page.`
    )
  }
  // Claimed only by an application that uses it, so Storage knows whose it is.
  const usesShort =
    JSON.stringify(manifest.seed ?? []).includes('{short}') || folders.some((folder) => folder.path.startsWith(short))
  if (usesShort && !existsSync(shortOwnerPath(short))) {
    writeJson(shortOwnerPath(short), { root: rootDir(), appId: app.id })
  }
  await placeSeeds(manifest.seed, {
    checkout,
    data,
    shared: appSharedDir(app.id),
    short,
    documents: electronApp.getPath('documents'),
    appData: electronApp.getPath('appData'),
    venvPython: toolchain.venvPython,
    folders: folderPaths(folders)
  })

  const extraEnv: Record<string, string> = {}
  // A branch must not write into the folder its siblings use; the manifest says
  // which variables point at that folder.
  for (const iso of manifest.isolate ?? []) {
    const dir = join(data, iso.dir)
    await mkdir(dir, { recursive: true })
    extraEnv[iso.env] = dir
  }
  for (const share of manifest.share ?? []) {
    if (share.env) extraEnv[share.env] = appShared(app.id, share.path)
  }

  await pullTextOnce(app, branch, log, signal)
  // Cancelled while the seeds were placed: nothing starts. Past this point each mode starts at once.
  signal.throwIfAborted()

  const start = startFor(manifest)
  const root = startDir(checkout, start)
  if (!existsSync(root)) throw new Error(`The start's folder, ${relative(checkout, root)}, is not in the sources.`)
  const ctx: RunContext = { toolchain, cwd: root, log, extraEnv }
  const label = `${manifest.name} · ${refLabel(branch)}`
  const { page, preload } = overlayFiles()
  // Switched off in Settings, the application starts exactly as it would without TryMyDev's tools.
  const overlay: OverlayOptions | undefined = preferences().overlay
    ? {
        page,
        preload,
        label,
        settings: overlaySettingsPath(app.id),
        report: reportSource(branch, state, log)
      }
    : undefined
  if (!overlay) log.line('[launch] tools overlay switched off in Settings')
  // An agent reaches an application through its overlay: without it, there is nothing to drive.
  const agent = overlay !== undefined && preferences().agent

  if (start.mode === 'electron') {
    // Checked at every start, a cached one too: Electron would show a dialog and wait.
    const main = missingMain(root)
    if (main) {
      throw new Error(
        `package.json starts the application from ${main}, which the build did not produce.\n` +
          'The project needs a "build" script that writes it, or a manifest naming its build commands.'
      )
    }
    const bin = state.electronBinary ?? process.execPath
    const link = agent ? pipeChannel() : undefined
    const relaunches = join(branchDir(app.id, branch.key), 'relaunch.json')
    rmSync(relaunches, { force: true })
    let child: ChildProcess
    const launchedAt = Date.now()
    try {
      child = toLogFile(log, (fd) => launchElectron(bin, root, data, overlay, link?.info, relaunches, ctx, fd))
    } catch (err) {
      link?.channel.close()
      throw err
    }
    const driver = link ? new Driver(link.channel) : undefined
    if (driver) log.line('[launch] agent access on')
    const entry = { child, pid: child.pid ?? 0, driver }
    const follow = followRelaunches(branch.key, relaunches, { image: basename(bin).toLowerCase(), since: launchedAt }, log, onExit)
    const started = trackStart(branch.key, entry, follow, log)
    watchLoadError(entry, log)
    await started(signal)
    return { detached: identity(child) }
  }

  if (start.mode === 'android') {
    const apk = state.apk ? join(branchDir(app.id, branch.key), state.apk) : findApk(checkout, start.apk)
    const session = await launchAndroid({ checkout, apk, manifest, start, toolchain, log, label, say, signal })
    const report = reportSource(branch, state, log)
    trackAndroid(branch.key, session, new AndroidDriver(session, label, report), onExit, log)
    return { device: `${session.device.model ?? session.device.serial}${session.device.emulator ? ' (emulator)' : ''}` }
  }

  if (start.mode === 'expo') {
    const port = await freePort(start.port ?? 8081)
    // Non-interactive: nothing asks the tester a question in a terminal they do not see.
    const env = { ...extraEnv, CI: '1', EXPO_NO_TELEMETRY: '1' }
    signal.throwIfAborted()
    const child = startProcess(substitute(start.run, port), { ...ctx, extraEnv: env, signal })
    let url: string
    try {
      const served = await waitForUrl(child, port, log)
      signal.throwIfAborted()
      url = expoUrl(served, port)
    } catch (err) {
      killTree(child)
      throw err
    }
    track(branch.key, { child, pid: child.pid ?? 0 }, onExit, log)
    log.line(`[launch] Expo Go opens ${url} — the phone must be on the same network as this computer`)
    return { url }
  }

  if (start.mode === 'command') {
    const child = toLogFile(log, (fd) => startProcess(start.run, ctx, fd))
    await trackStart(branch.key, { child, pid: child.pid ?? 0 }, onExit, log)(signal)
    return { detached: identity(child) }
  }

  // {port} becomes a free port, so two branches run side by side; without it, the
  // manifest's port is simply where the server is expected.
  const templated = start.run.includes('{port}') || (start.url ?? '').includes('{port}')
  const port = templated ? await freePort(start.port) : start.port
  // Something already there would answer at once, and the window would open on it. This branch's own
  // server never is: a branch running is not started again.
  if (!templated && port !== undefined && (await answersAnywhere(port))) {
    throw new Error(`Port ${port} is already in use by another program: close it, then start again.`)
  }
  signal.throwIfAborted()
  const child = startProcess(substitute(start.run, port), { ...ctx, signal })

  let url: string
  try {
    url = start.url ? substitute(start.url, port) : await waitForUrl(child, port, log)
    signal.throwIfAborted()
  } catch (err) {
    killTree(child)
    throw err
  }

  const { window, driver } = openWindow(url, label, branch.key, overlay, agent)
  track(branch.key, { child, pid: child.pid ?? 0, window, driver }, onExit, log)
  log.line(`[launch] serving ${url}`)
  return { url }
}

/**
 * Takes back an application still running from before TryMyDev restarted. Its exit
 * code is out of reach, so it is polled until it is gone.
 */
export function adopt(key: string, pid: number, onExit: () => void): void {
  running.set(key, { pid })
  const timer = setInterval(() => {
    if (isAlive(pid)) return
    clearInterval(timer)
    forget(key)
    onExit()
  }, 2000)
  timer.unref()
}

function track(
  key: string,
  entry: Running & { child: ChildProcess },
  onExit: (code: number | null, reason?: string) => void,
  log: BranchLog
): void {
  running.set(key, entry)
  entry.child.on('error', (err) => log.line(`[launch] ${err.message}`))
  entry.child.on('close', (code) => {
    forget(key)
    entry.driver?.close()
    closeWindow(entry.window)
    log.line(`[launch] stopped (code ${code})`)
    if (entry.failure) onExit(code || 1, entry.failure)
    else onExit(entry.stopped ? null : code)
  })
  entry.window?.on('closed', () => {
    if (!running.has(key)) return
    entry.stopped = true
    killTree(entry.child)
  })
}

/** How long the process Electron starts after a relaunch has to say its PID. */
export const RELAUNCH_WAIT_MS = 15_000
const RELAUNCH_POLL_MS = 250
const ALIVE_POLL_MS = 1000

/**
 * An application that relaunched itself (mockoon's dev build, at every hot reload) ends with code 0 while
 * the process Electron started after it runs on: that one is followed instead, by its PID — and the one
 * after it, if it relaunches too. Only an injected application notes its relaunches (`inject.ts`).
 *
 * The note is written by the branch's code: the PID it names is followed — and killed by Stop — only if it
 * runs the launched Electron and started after the process it replaces (`isSuccessor`).
 */
function followRelaunches(
  key: string,
  file: string,
  expected: { image: string; since: number },
  log: BranchLog,
  onExit: (code: number | null, reason?: string) => void
): (code: number | null, reason?: string) => void {
  let since = expected.since
  // `endedPid`: the followed process that ended — the note may still name the one before it.
  const ended = (code: number | null, reason?: string, endedPid?: number): void => {
    const note = code === 0 ? readRelaunch(file) : undefined
    const from = endedPid === undefined || note?.relaunching === endedPid ? note?.relaunching : undefined
    if (from === undefined) return onExit(code, reason)
    // Stop pressed while the next process is not known yet: it is stopped as soon as it is.
    const entry: Running = { pid: from, onStop: () => undefined }
    running.set(key, entry)
    void relaunchedPid(file, from).then(async (pid) => {
      const startedAt = pid === undefined ? undefined : await isSuccessor(pid, expected.image, since)
      if (running.get(key) !== entry) return
      if (pid === undefined || startedAt === undefined) {
        forget(key)
        log.line(
          pid === undefined
            ? '[launch] the application asked for a relaunch, but no new process said so'
            : `[launch] the application named PID ${pid} as its relaunch, which is not a new ${expected.image}: not followed`
        )
        return onExit(entry.stopped ? null : code, reason)
      }
      since = startedAt
      log.line(`[launch] relaunched itself: following PID ${pid}`)
      entry.pid = pid
      entry.onStop = undefined
      if (entry.stopped) killTree(pid)
      const timer = setInterval(() => {
        if (isAlive(pid)) return
        clearInterval(timer)
        forget(key)
        log.line('[launch] stopped')
        ended(entry.stopped ? null : 0, undefined, pid)
      }, ALIVE_POLL_MS)
      timer.unref()
    })
  }
  return ended
}

/** macOS's `ps -o lstart` gives whole seconds. */
const START_TIME_SLACK_MS = 1_500

/**
 * When `pid` started, if it is alive, runs `image` and started after `since` — what a process Electron
 * relaunched is. Otherwise undefined: the tester's editor, or TryMyDev itself, named by a branch.
 */
export async function isSuccessor(pid: number, image: string, since: number): Promise<number | undefined> {
  if (!isAlive(pid) || (await processImage(pid)) !== image) return undefined
  const startedAt = await processStartTime(pid)
  return startedAt !== undefined && startedAt >= since - START_TIME_SLACK_MS ? startedAt : undefined
}

/** The PID the next process wrote, other than the one that asked; undefined after `RELAUNCH_WAIT_MS`. */
export async function relaunchedPid(file: string, from: number, ms = RELAUNCH_WAIT_MS): Promise<number | undefined> {
  const until = Date.now() + ms
  for (;;) {
    const pid = readRelaunch(file)?.pid
    if (pid !== undefined && pid !== from) return pid
    if (Date.now() >= until) return undefined
    await new Promise((resolve) => setTimeout(resolve, RELAUNCH_POLL_MS))
  }
}

/**
 * A window or a command has no address to wait for: one ending in error this soon did not start, and the
 * next way the manifest lists is tried (BoostNote's `dev:electron` without its `.env`, wav2bar's arguments).
 */
export const EARLY_EXIT_MS = 10_000

/**
 * Tracks an application with no address, and returns the wait for its first seconds: it throws when the
 * application ends in error within them. One that closes cleanly that soon is told as closed, after the
 * start returned.
 */
function trackStart(
  key: string,
  entry: Running & { child: ChildProcess },
  onExit: (code: number | null, reason?: string) => void,
  log: BranchLog
): (signal: AbortSignal) => Promise<void> {
  let early = true
  let closed: (exit: { code: number | null; reason?: string }) => void = () => {}
  const ended = new Promise<{ code: number | null; reason?: string }>((resolve) => (closed = resolve))
  track(key, entry, (code, reason) => (early ? closed({ code, reason }) : onExit(code, reason)), log)
  return async (signal) => {
    let timer: NodeJS.Timeout | undefined
    let aborted = (): void => {}
    const up = new Promise<'up'>((resolve) => {
      timer = setTimeout(() => resolve('up'), EARLY_EXIT_MS)
      aborted = () => resolve('up')
      if (signal.aborted) resolve('up')
      signal.addEventListener('abort', aborted, { once: true })
    })
    const outcome = await Promise.race([ended, up]).finally(() => {
      clearTimeout(timer)
      signal.removeEventListener('abort', aborted)
    })
    early = false
    if (outcome === 'up') return
    const { code, reason } = outcome
    if (code) throw new Error(entry.failure ?? `The application stopped (code ${code}) within ${EARLY_EXIT_MS / 1000} seconds of its start.`)
    setImmediate(() => onExit(code, reason))
  }
}

/** What Electron prints before the dialog it shows when an application's main script throws. */
export const LOAD_ERROR = 'App threw an error during load'
const LOAD_WATCH_MS = 60_000
const LOAD_POLL_MS = 500

/** The error Electron printed after `LOAD_ERROR`, when the log holds it. */
export function loadError(text: string): string | undefined {
  const lines = text.split(/\r?\n/)
  const at = lines.findIndex((line) => line.includes(LOAD_ERROR))
  if (at === -1) return undefined
  return lines.slice(at + 1).find((line) => line.trim() !== '')?.trim() ?? 'unknown error'
}

/**
 * An application whose main script throws shows Electron's error dialog and waits there: it would
 * count as running, and the tester would read a stack trace. Its log says so first: the application
 * is stopped and the error reported as a failure. Only the first minute is watched, from where the
 * log stood at the launch: an error later on is the application's own business.
 */
function watchLoadError(entry: Running & { child: ChildProcess }, log: BranchLog): void {
  let from = 0
  try {
    from = statSync(log.path).size
  } catch {
    /* not written yet */
  }
  let seen = ''
  const started = Date.now()
  const timer = setInterval(() => {
    const live = [...running.values()].includes(entry)
    if (!live || Date.now() - started > LOAD_WATCH_MS) return clearInterval(timer)
    try {
      const fd = openSync(log.path, 'r')
      try {
        const size = statSync(log.path).size
        const buffer = Buffer.alloc(Math.max(0, size - from))
        readSync(fd, buffer, 0, buffer.length, from)
        from = size
        seen += buffer.toString('utf-8')
      } finally {
        closeSync(fd)
      }
    } catch {
      return
    }
    const error = loadError(seen)
    if (!error) return
    clearInterval(timer)
    entry.failure = `The application failed to load: ${error}`
    log.line(`[launch] ${entry.failure} — stopped instead of waiting on Electron's error dialog`)
    killTree(entry.child)
  }, LOAD_POLL_MS)
  timer.unref()
}

/**
 * An application on an Android device has no process here: it is followed by its PID on the
 * device. Gone with a crash recorded, it failed; gone otherwise — closed, or its mirror window
 * closed — it simply ended.
 */
function trackAndroid(
  key: string,
  session: AndroidLaunch,
  driver: AndroidDriver,
  onExit: (code: number | null, reason?: string) => void,
  log: BranchLog
): void {
  let done = false
  const entry: Running = { pid: session.pid ?? 0, driver }
  const finish = (code: number | null): void => {
    if (done) return
    done = true
    clearInterval(timer)
    forget(key)
    void stopAndroid(session)
    log.line(`[launch] stopped${code ? ' (crashed)' : ''}`)
    onExit(entry.stopped ? null : code, code ? crash() : undefined)
  }
  entry.onStop = () => finish(null)
  running.set(key, entry)
  // The flush makes a crash whose last lines just came in count.
  const crash = (): string | undefined => {
    session.problems.flush()
    return session.journal.snapshot().errors.find((e) => e.kind === 'crash')?.text
  }
  const timer = setInterval(() => {
    void stillRunning(session).then((alive) => {
      if (!alive) finish(crash() ? 1 : 0)
    }, () => finish(1))
  }, 3000)
  timer.unref()
  session.mirror?.on('close', () => finish(0))
}

/**
 * Expo Go reaches the dev server over the network, at this computer's address: what Expo prints
 * when it says it, else the first private IPv4 address of the computer.
 */
export function expoUrl(served: string, port: number): string {
  if (served.startsWith('exp://')) return served
  const addresses = Object.values(networkInterfaces())
    .flat()
    .filter((a): a is NonNullable<typeof a> => !!a && a.family === 'IPv4' && !a.internal)
    .map((a) => a.address)
  const lan = addresses.find((a) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a)) ?? addresses[0] ?? '127.0.0.1'
  return `exp://${lan}:${port}`
}

/** A PID alone could be reused by another program; with its executable and start time it cannot. */
function identity(child: ChildProcess): BranchState['running'] {
  return child.pid === undefined
    ? undefined
    : { pid: child.pid, image: basename(child.spawnfile).toLowerCase(), startedAt: Date.now() }
}

function closeWindow(window?: BrowserWindow): void {
  if (window && !window.isDestroyed()) window.destroy()
}

/**
 * An application that outlives TryMyDev writes straight into the log file: through
 * a pipe, its first line after TryMyDev quits would fail with EPIPE and crash it.
 */
function toLogFile(log: BranchLog, spawnWith: (fd: number) => ChildProcess): ChildProcess {
  const fd = openSync(log.path, 'a')
  try {
    return spawnWith(fd)
  } finally {
    closeSync(fd)
  }
}

// ── Electron applications ─────────────────────────────────────────────────────

/**
 * The entry package.json names for Electron when nothing is there once built — as Electron reads
 * it: the file, with `.js`, or a folder's index.js. Electron would only show a dialog and exit 1.
 */
export function missingMain(checkout: string): string | undefined {
  let main: unknown
  try {
    main = (JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf-8')) as { main?: unknown }).main
  } catch {
    return undefined
  }
  if (typeof main !== 'string' || !main) return undefined
  const path = join(checkout, main)
  return [path, `${path}.js`, join(path, 'index.js')].some((p) => existsSync(p)) ? undefined : main
}

/** Electron major the checkout expects, e.g. "42". */
export function expectedElectronMajor(checkout: string): string | undefined {
  const path = join(checkout, 'package.json')
  if (!existsSync(path)) return undefined
  try {
    const pkg = JSON.parse(readFileSync(path, 'utf-8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    return (pkg.devDependencies?.electron ?? pkg.dependencies?.electron)?.match(/(\d+)/)?.[1]
  } catch {
    return undefined
  }
}

/**
 * Our own binary runs the branch when the major matches — it saves a 150 MB
 * download per branch. Three cases force the branch to bring its own: a different
 * major; a packaged launcher, which has no default app and ignores the folder it is
 * handed; and an AppImage, whose mount disappears when it quits.
 */
export function needsOwnElectron(major: string | undefined): boolean {
  if (electronApp.isPackaged || process.env.APPIMAGE) return true
  return major !== undefined && major !== process.versions.electron.split('.')[0]
}

/** Absolute path of the Electron a checkout brings with it. */
export async function resolveElectronBinary(ctx: RunContext): Promise<string> {
  const out = await capture(`node -p "require('electron')"`, ctx)
  const line = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .pop()
  if (!line || !existsSync(line)) throw new Error('Electron binary of the branch not found.')
  return line
}

/**
 * Electron's default app preloads `-r` modules before the application's code: the overlay
 * gets into its windows without touching the checkout. Without a build of it, the
 * application still starts — a missing `-r` module would stop it.
 */
function launchElectron(
  bin: string,
  checkout: string,
  data: string,
  overlay: OverlayOptions | undefined,
  link: AgentLinkInfo | undefined,
  relaunches: string,
  ctx: RunContext,
  output: number
): ChildProcess {
  const { inject } = overlayFiles()
  const preload = overlay && existsSync(inject) ? ['-r', inject] : []
  if (overlay && preload.length === 0) ctx.log.line(`[launch] no overlay: ${inject} is missing`)
  const args = [...preload, checkout, `--user-data-dir=${data}`]
  ctx.log.line(`[launch] ${bin} ${args.join(' ')}`)
  // Detached so closing TryMyDev does not take the application down with it.
  return spawn(bin, args, {
    cwd: checkout,
    env: {
      ...buildEnv(ctx),
      ...(overlay ? { TRYMYDEV_OVERLAY: JSON.stringify(overlay), [RELAUNCH_FILE]: relaunches } : {}),
      ...(overlay && link ? { TRYMYDEV_AGENT: JSON.stringify(link) } : {})
    },
    detached: true,
    stdio: ['ignore', output, output],
    windowsHide: false
  })
}

// ── Servers ───────────────────────────────────────────────────────────────────

function substitute(line: string, port?: number): string {
  return port === undefined ? line : line.replace(/\{port\}/g, String(port))
}

/** A free port per branch, so two branches of the same app can run side by side. */
async function freePort(preferred?: number): Promise<number> {
  const start = preferred ?? 3000
  for (let port = start; port < start + 200; port++) {
    if (await isFree(port)) return port
  }
  throw new Error(`No free port found from ${start}.`)
}

/** Both loopback addresses: a server started by `localhost` often listens on ::1 alone. */
const LOOPBACK = ['127.0.0.1', '::1'] as const

/**
 * Taken when anything answers on it — on Windows, a server listening on every address
 * does not stop another from listening on 127.0.0.1, and would shadow it — or when
 * 127.0.0.1 cannot be listened on. Only loopback is tried: listening on every address
 * would bring up the firewall prompt.
 */
async function isFree(port: number): Promise<boolean> {
  if (await answersAnywhere(port)) return false
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.once('listening', () => server.close(() => resolve(true)))
    server.listen(port, '127.0.0.1')
  })
}

/**
 * A server may take minutes to start on a slow disk, or while an antivirus scans a fresh
 * environment: only one that neither prints nor serves anything for this long is given up.
 */
const SILENCE_MS = 5 * 60_000

/** The longest line kept while waiting for its end. */
const LINE_MAX = 8192

/**
 * Frameworks announce their address in their own way, so we watch the output for
 * one — and, when the port is known, we also simply wait for it to answer. The
 * application stopping first, or a cancellation killing it, ends the wait. Its
 * output stops being read once the wait is over: a server prints for hours.
 */
async function waitForUrl(child: ChildProcess, port: number | undefined, log: BranchLog): Promise<string> {
  let settled = false
  let silence: NodeJS.Timeout | undefined
  const listeners: Array<[NodeJS.ReadableStream | null, (chunk: Buffer) => void]> = []
  const listen = (stream: NodeJS.ReadableStream | null, listener: (chunk: Buffer) => void): void => {
    listeners.push([stream, listener])
    stream?.on('data', listener)
  }
  const quiet = new Promise<string>((_resolve, reject) => {
    const arm = (): void => {
      clearTimeout(silence)
      silence = setTimeout(
        () => reject(new Error(`The application printed and served nothing for ${SILENCE_MS / 60_000} minutes.`)),
        SILENCE_MS
      )
    }
    arm()
    listen(child.stdout, arm)
    listen(child.stderr, arm)
  })
  const stopped = new Promise<never>((_resolve, reject) =>
    child.once('close', (code) => reject(new Error(`The application stopped (code ${code}) before serving anything.`)))
  )
  stopped.catch(() => {})
  const fromOutput = new Promise<string>((resolve) => {
    const scanLine = (raw: string): void => {
      // Vite colours its port (an escape code around `5173`): read as printed, the address was invalid.
      const text = stripAnsi(raw)
      // Expo says where Expo Go finds its server; that address wins over a local one.
      const expo = text.match(/exp:\/\/[\w.-]+:\d+/)
      if (expo) return resolve(expo[0])
      // `[HPM] Proxy created: /api -> http://localhost:8080` names the backend, not what serves the page.
      if (/proxy/i.test(text)) return
      // Without a scheme when it says it listens: Radicale's `Listening on '127.0.0.1:5232'`.
      const bare = text.match(/\b(?:listening|serving|running|started|bound)\b[^\r\n]{0,40}?[\s'"(@]((?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\[::\]):\d{2,5})(?![\d/])/i)
      const match = text.match(/https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\[::\])(:\d+)?\S*/)?.[0] ?? (bare ? `http://${bare[1]}` : undefined)
      // A server listening on every address prints that address; it is reached on loopback.
      if (match) resolve(match.replace(/[).,'"]+$/, '').replace('//0.0.0.0', '//127.0.0.1').replace('//[::]', '//[::1]'))
    }
    // Whole lines only: an address split across two chunks (`localhost:51` | `73/`) gave the wrong port.
    const reader = (): ((chunk: Buffer) => void) => {
      let pending = ''
      return (chunk) => {
        const lines = (pending + chunk.toString()).split('\n')
        pending = lines.pop()!.slice(-LINE_MAX)
        for (const line of lines) scanLine(line)
      }
    }
    listen(child.stdout, reader())
    listen(child.stderr, reader())
  })
  const candidates = port === undefined ? [fromOutput, quiet, stopped] : [fromOutput, quiet, stopped, pollPort(port, () => settled)]

  try {
    const url = await Promise.race(candidates)
    log.line(`[launch] address detected: ${url}`)
    // An address printed is not one served: Next prints its own, then stops on a project with no `app` or `pages`.
    // Host then port, read by hand: webpack prints `localhost:9527&sockPath=…`, which `new URL` refuses.
    const printed = Number(url.match(/^https?:\/\/(?:\[[^\]]*\]|[^/:[\]]+):(\d+)/)?.[1] ?? 0)
    if (!printed) return url
    // The port TryMyDev chose is polled too: a printed address that never answers no longer waits forever.
    const known = port !== undefined && port !== printed ? [pollPort(port, () => settled)] : []
    const served = await Promise.race([pollPort(printed, () => settled), ...known, quiet, stopped])
    if (port !== undefined && port !== printed && served.endsWith(`:${port}`)) {
      log.line(`[launch] served on ${served}, not on the address printed`)
      return served
    }
    return url
  } finally {
    settled = true
    clearTimeout(silence)
    for (const [stream, listener] of listeners) stream?.off('data', listener)
  }
}

async function pollPort(port: number, done: () => boolean): Promise<string> {
  while (!done()) {
    if (await answers(port, '127.0.0.1')) return `http://127.0.0.1:${port}`
    if (await answers(port, '::1')) return `http://[::1]:${port}`
    await new Promise((r) => setTimeout(r, 500))
  }
  return ''
}

async function answersAnywhere(port: number): Promise<boolean> {
  for (const host of LOOPBACK) {
    if (await answers(port, host)) return true
  }
  return false
}

function answers(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
    socket.setTimeout(1000, () => {
      socket.destroy()
      resolve(false)
    })
  })
}

/**
 * A tested web application gets a sandboxed window of its own, with the cookies and
 * permissions of its branch only, no way to navigate TryMyDev elsewhere, and the overlay.
 */
function openWindow(
  url: string,
  title: string,
  key: string,
  overlay: OverlayOptions | undefined,
  agent: boolean
): { window: BrowserWindow; driver?: Driver } {
  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    title,
    icon: appIcon(),
    autoHideMenuBar: true,
    backgroundColor: '#12131a',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: branchSession(key) }
  })
  window.setMenuBarVisibility(false)
  confine(window.webContents, url)
  void window.loadURL(url)
  if (!overlay) return { window }
  const journal = new Journal()
  const recording = watchContents(window.webContents, journal, true)
  attachOverlay(window, overlay, journal, recording)
  if (!agent) return { window }
  const target = new AgentTarget(overlay, journal)
  target.add(window, recording)
  return { window, driver: new Driver(localChannel(target)) }
}
