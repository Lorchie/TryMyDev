import { app, WebContentsView, type BrowserWindow } from 'electron'
import { AgentTarget, connectAgent, type AgentLinkInfo } from './agent'
import { splitOwnArguments } from './argv'
import { attachOverlay, type OverlayOptions } from './attach'
import { Journal, watchContents } from './journal'
import { RELAUNCH_FILE, RELAUNCHED, writeRelaunch } from './relaunch'

/**
 * Preloaded into a tested Electron application — `electron -r inject.js <checkout>`, which
 * Electron's default app runs before the application's own code — so every window it opens
 * gets the overlay. Nothing here may break the application: a failure is only logged, and
 * nothing changes how it handles its own errors.
 */

/** Dialogs and splash screens are left alone. */
const SMALLEST = { width: 400, height: 300 }

const log = (message: string): void => console.error(`[trymydev] ${message}`)
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

function install(options: OverlayOptions, link?: AgentLinkInfo): void {
  if (typeof WebContentsView !== 'function') {
    log(`no overlay: Electron ${process.versions.electron} predates WebContentsView (30)`)
    return
  }
  // One journal for the application: its main process fails for every window at once.
  const journal = new Journal()
  // A monitor, unlike an `uncaughtException` listener, leaves the application's own handling as it was.
  process.on('uncaughtExceptionMonitor', (err, origin) => {
    const what = origin === 'unhandledRejection' ? 'Unhandled rejection' : 'Uncaught exception'
    journal.add('crash', `Main process: ${what}: ${messageOf(err).split('\n')[0]}`, err instanceof Error ? err.stack : undefined)
  })
  app.on('child-process-gone', (_event, details) => {
    if (details.reason !== 'clean-exit') {
      journal.add('crash', `The ${details.type} process is gone: ${details.reason} (exit code ${details.exitCode})`)
    }
  })

  // Only when TryMyDev was asked to let an agent drive the application.
  const agent = link ? new AgentTarget(options, journal) : undefined
  if (link && agent) connectAgent(link, agent, log)

  const attached = new WeakSet<BrowserWindow>()
  const attach = (window: BrowserWindow): void => {
    if (attached.has(window) || window.isDestroyed() || window.getParentWindow()) return
    const [width, height] = window.getContentSize()
    if (width < SMALLEST.width || height < SMALLEST.height) return
    attached.add(window)
    try {
      const recording = watchContents(window.webContents, journal)
      attachOverlay(window, options, journal, recording)
      agent?.add(window, recording)
    } catch (err) {
      log(`no overlay on a window: ${messageOf(err)}`)
    }
  }
  app.on('browser-window-created', (_event, window) => {
    if (window.isVisible()) attach(window)
    else window.once('show', () => attach(window))
  })
}

/**
 * The application sees the command line it would have without TryMyDev; a relaunch it asks for gets
 * those arguments back, or it would start outside its branch's data folder.
 */
function hideOwnArguments(): void {
  const { argv, own } = splitOwnArguments(process.argv, __filename)
  if (own.length === 0) return
  process.argv = argv
  const relaunch = app.relaunch.bind(app)
  app.relaunch = (options = {}) => relaunch({ ...options, args: [...own, ...(options.args ?? process.argv.slice(1))] })
}

/**
 * A branch never starts with the tester's computer: launched from a checkout, the login item names
 * Electron's binary without the application (an empty Electron window at every log-in).
 */
function refuseLoginItems(): void {
  app.setLoginItemSettings = (settings) => {
    if (settings.openAtLogin) log('starting with the computer refused: a tested branch')
  }
}

/** TryMyDev follows the process Electron starts after a relaunch: this one says it asked, the next says its PID. */
function noteRelaunches(): void {
  const file = process.env[RELAUNCH_FILE]
  if (!file) return
  const parent = Number(process.env[RELAUNCHED])
  if (process.env[RELAUNCHED]) {
    delete process.env[RELAUNCHED]
    // The asking process is kept in the note: TryMyDev may read it only after this one wrote.
    writeRelaunch(file, { ...(Number.isInteger(parent) && parent > 0 ? { relaunching: parent } : {}), pid: process.pid })
  }
  const relaunch = app.relaunch.bind(app)
  app.relaunch = (options) => {
    try {
      process.env[RELAUNCHED] = String(process.pid)
      writeRelaunch(file, { relaunching: process.pid })
    } catch (err) {
      log(`relaunch not noted: ${messageOf(err)}`)
    }
    relaunch(options)
  }
}

try {
  hideOwnArguments()
} catch (err) {
  log(`arguments left as they are: ${messageOf(err)}`)
}
try {
  noteRelaunches()
} catch (err) {
  log(`relaunches not followed: ${messageOf(err)}`)
}
try {
  refuseLoginItems()
} catch (err) {
  log(`login items left as they are: ${messageOf(err)}`)
}

const raw = process.env.TRYMYDEV_OVERLAY
const rawLink = process.env.TRYMYDEV_AGENT
// The application's own child processes have no use for them.
delete process.env.TRYMYDEV_OVERLAY
delete process.env.TRYMYDEV_AGENT
try {
  if (raw) install(JSON.parse(raw) as OverlayOptions, rawLink ? (JSON.parse(rawLink) as AgentLinkInfo) : undefined)
} catch (err) {
  log(`no overlay: ${messageOf(err)}`)
}
