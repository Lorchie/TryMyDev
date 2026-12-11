import assert from 'node:assert/strict'
import { BrowserWindow } from 'electron'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { BranchLog } from './logger'
import { appShared, branchDataDir, checkoutDir, shortDir, shortOwnerPath } from './paths'
import { processStartTime, type Toolchain } from './proc'
import { adopt, EARLY_EXIT_MS, expectedElectronMajor, isSuccessor, LOAD_ERROR, loadError, missingMain, expoUrl, reportSource, isRunning, launch, needsOwnElectron, relaunchedPid, stop, untilStopped, type LaunchResult } from './runner'
import { setPreference } from './settings'
import { cleanup, isAlive, until, useUserData } from './testing'
import type { App, Branch, Manifest } from './types'

interface StubWindow {
  url?: string
  destroy(): void
}
const windows = (BrowserWindow as unknown as { opened: StubWindow[] }).opened

const app: App = { id: 'app', name: 'App', addedAt: '' }
const toolchain: Toolchain = {
  pathDirs: [],
  node: { id: 'test', bin: process.execPath, dir: dirname(process.execPath) }
}
const server = `const http = require('http')
const port = Number(process.argv[2])
http.createServer((req, res) => res.end('served')).listen(port, '127.0.0.1', () => console.log('Listening on http://127.0.0.1:' + port))`

let data: string
let count = 0
let ipv6 = false

before(async () => {
  data = useUserData()
  const probe = createServer()
  ipv6 = await new Promise<boolean>((resolve) => {
    probe.once('error', () => resolve(false))
    probe.listen(0, '::1', () => probe.close(() => resolve(true)))
  })
})
after(() => cleanup(data))

function branch(files: Record<string, string> = {}): Branch {
  const ref = `b${++count}`
  const b: Branch = { key: `${ref}-00000000`, appId: app.id, kind: 'github', owner: 'o', repo: 'r', ref, addedAt: '' }
  const dir = checkoutDir(app.id, b.key)
  mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content)
  return b
}

interface Started extends LaunchResult {
  exit: () => number | null | undefined
  log: BranchLog
}

async function start(b: Branch, manifest: Manifest, signal = new AbortController().signal): Promise<Started> {
  let code: number | null | undefined
  const log = new BranchLog(app.id, b.key)
  const result = await launch(app, b, manifest, {}, toolchain, log, signal, (c) => {
    code = c
  })
  return { ...result, exit: () => code, log }
}

describe('expectedElectronMajor', () => {
  /** A project folder holding only this package.json, or none at all. */
  const project = (name: string, pkg?: string): string => {
    const dir = join(data, 'projects', name)
    mkdirSync(dir, { recursive: true })
    if (pkg !== undefined) writeFileSync(join(dir, 'package.json'), pkg)
    return dir
  }

  it("names a main the build did not produce, as Electron would look for it", () => {
    const built = project('built', JSON.stringify({ main: 'out/main' }))
    mkdirSync(join(built, 'out'), { recursive: true })
    writeFileSync(join(built, 'out', 'main.js'), '')
    assert.equal(missingMain(built), undefined)
    assert.equal(missingMain(project('unbuilt', JSON.stringify({ main: '.webpack/main/index.cjs' }))), '.webpack/main/index.cjs')
    assert.equal(missingMain(project('nomain', '{}')), undefined)
  })

  it('reads the major from devDependencies or dependencies', () => {
    const dev = project('dev', JSON.stringify({ devDependencies: { electron: '^42.4.1' } }))
    const prod = project('prod', JSON.stringify({ dependencies: { electron: '33.0.0' } }))
    assert.equal(expectedElectronMajor(dev), '42')
    assert.equal(expectedElectronMajor(prod), '33')
  })

  it('knows nothing without package.json, without Electron or with broken JSON', () => {
    for (const dir of [project('empty'), project('plain', '{}'), project('broken', '{ nope')]) {
      assert.equal(expectedElectronMajor(dir), undefined)
    }
  })
})

describe('needsOwnElectron', () => {
  before(() => {
    Object.defineProperty(process.versions, 'electron', { value: '42.4.1', configurable: true })
  })

  it('reuses our Electron for the same major, and only then', () => {
    assert.equal(needsOwnElectron('42'), false)
    assert.equal(needsOwnElectron(undefined), false)
    assert.equal(needsOwnElectron('33'), true)
  })

  it('always brings the branch its own once TryMyDev is packaged', () => {
    process.env.TRYMYDEV_PACKAGED = '1'
    try {
      assert.equal(needsOwnElectron('42'), true)
    } finally {
      delete process.env.TRYMYDEV_PACKAGED
    }
  })
})

describe('launch', () => {
  it('serves a web application on a free port, and stopping it is not a crash', async () => {
    const b = branch({ 'server.js': server })
    const run = await start(b, { name: 'Web', start: { mode: 'web', run: 'node server.js {port}', port: 4600 } })

    assert.match(run.url ?? '', /^http:\/\/127\.0\.0\.1:46\d\d$/)
    assert.equal(run.detached, undefined, 'a server ends with TryMyDev')
    assert.equal(await (await fetch(run.url!)).text(), 'served')
    const window = windows.at(-1) as unknown as {
      url: string
      options: { webPreferences: { partition: string; sandbox: boolean } }
      contentView: { children: { webContents: { ipc: { handlers: Record<string, () => unknown> } } }[] }
    }
    assert.equal(window.url, run.url)
    assert.equal(window.options.webPreferences.partition, `persist:branch-${b.key}`)
    assert.equal(window.options.webPreferences.sandbox, true)
    assert.match((window.options as { icon?: string }).icon ?? '', /resources[\\/]icon\.(ico|png)$/)
    const overlay = window.contentView.children.at(-1)
    const info = (await overlay?.webContents.ipc.handlers['overlay:info']()) as { label: string } | undefined
    assert.equal(isRunning(b.key), true)

    stop(b.key)
    assert.equal(info?.label, `Web · ${b.ref}`)
    await until(() => run.exit() !== undefined)
    assert.equal(run.exit(), null)
    assert.equal(isRunning(b.key), false)
    await assert.rejects(fetch(run.url!))
  })

  it('lets a start asked right after Stop wait for the process to be gone', async () => {
    const b = branch({ 'server.js': server })
    const run = await start(b, { name: 'Web', start: { mode: 'web', run: 'node server.js {port}', port: 4650 } })
    stop(b.key)
    assert.equal(isRunning(b.key), true, 'still there while its process ends')
    await untilStopped(b.key)
    assert.equal(isRunning(b.key), false)
    assert.equal(run.exit(), null)
  })

  it('gives two branches of one application two ports', async () => {
    const one = branch({ 'server.js': server })
    const two = branch({ 'server.js': server })
    const manifest: Manifest = { name: 'Web', start: { mode: 'web', run: 'node server.js {port}', port: 4700 } }
    const first = await start(one, manifest)
    const second = await start(two, manifest)
    try {
      assert.notEqual(first.url, second.url)
    } finally {
      stop(one.key)
      stop(two.key)
      await until(() => first.exit() !== undefined && second.exit() !== undefined)
    }
  })

  it('skips a port another program listens on, even on every address', async () => {
    // On Windows a server on every address does not stop another from listening on 127.0.0.1.
    const holder = createServer()
    await new Promise<void>((resolve) => {
      holder.once('error', () => holder.listen(4850, '0.0.0.0', resolve))
      holder.listen(4850, '::', resolve)
    })
    try {
      const b = branch({ 'server.js': server })
      const run = await start(b, { name: 'Web', start: { mode: 'web', run: 'node server.js {port}', port: 4850 } })
      assert.notEqual(run.url, 'http://127.0.0.1:4850')
      stop(b.key)
      await until(() => run.exit() !== undefined)
    } finally {
      await new Promise((resolve) => holder.close(resolve))
    }
  })

  it('finds a server listening on ::1 alone', async (t) => {
    if (!ipv6) return t.skip('no IPv6 loopback here')
    const b = branch({ 'v6.js': `require('http').createServer((q, r) => r.end('v6')).listen(4870, '::1')` })
    const run = await start(b, { name: 'V6', start: { mode: 'web', run: 'node v6.js', port: 4870 } })
    assert.equal(run.url, 'http://[::1]:4870')
    stop(b.key)
    await until(() => run.exit() !== undefined)
  })

  it('reads whole lines, past a proxy line, an address printed in two pieces', async () => {
    const script = `
      const port = Number(process.argv[2])
      require('http').createServer((q, r) => r.end('ok')).listen(port, '127.0.0.1', () => {
        console.log('[HPM] Proxy created: /api  -> http://localhost:8080')
        process.stdout.write('  Local: http://localhost:' + String(port).slice(0, 2))
        setTimeout(() => process.stdout.write(String(port).slice(2) + '/\\n'), 100)
      })`
    const b = branch({ 'split.js': script })
    const run = await start(b, { name: 'Split', start: { mode: 'web', run: 'node split.js {port}', port: 4900 } })
    assert.match(run.url ?? '', /^http:\/\/localhost:49\d\d\/$/)
    stop(b.key)
    await until(() => run.exit() !== undefined)
  })

  it('reads an address printed without its scheme by a server saying it listens (Radicale)', async () => {
    const b = branch({ 'bare.js': `require('http').createServer((q, r) => r.end('ok')).listen(4890, '127.0.0.1', () => console.log("[INFO] Listening on '127.0.0.1:4890'"))` })
    const run = await start(b, { name: 'Bare', start: { mode: 'web', run: 'node bare.js' } })
    assert.equal(run.url, 'http://127.0.0.1:4890')
    stop(b.key)
    await until(() => run.exit() !== undefined)
  })

  it('opens a server announcing every address on loopback', async () => {
    const b = branch({ 'all.js': `require('http').createServer((q, r) => r.end('ok')).listen(4880, '0.0.0.0', () => console.log('Serving on http://0.0.0.0:4880/'))` })
    const run = await start(b, { name: 'All', start: { mode: 'web', run: 'node all.js' } })
    assert.equal(run.url, 'http://127.0.0.1:4880/')
    stop(b.key)
    await until(() => run.exit() !== undefined)
  })

  it('stops the server when the user closes its window', async () => {
    const b = branch({ 'server.js': server })
    const run = await start(b, { name: 'Web', start: { mode: 'web', run: 'node server.js {port}', port: 4750 } })
    windows.at(-1)?.destroy()
    await until(() => run.exit() !== undefined)
    assert.equal(run.exit(), null)
    assert.equal(isRunning(b.key), false)
  })

  it('fails at once when the application dies before serving', async () => {
    const b = branch()
    await assert.rejects(
      start(b, { name: 'Crash', start: { mode: 'web', run: 'node -e "process.exit(1)"', port: 4800 } }),
      /stopped \(code 1\) before serving anything/
    )
    assert.equal(isRunning(b.key), false)
  })

  it('fails when the address printed never answers before the application stops (Next without `app`)', async () => {
    const b = branch({ 'dev.js': `console.log('  - Local: http://localhost:4883'); setTimeout(() => process.exit(0), 300)` })
    await assert.rejects(start(b, { name: 'Next', start: { mode: 'web', run: 'node dev.js', port: 4883 } }), /stopped \(code 0\) before serving anything/)
    assert.equal(isRunning(b.key), false)
  })

  it('waits on the port of an address no URL parser accepts (webpack 4)', async () => {
    const b = branch({ 'dev.js': "require('http').createServer((q, r) => r.end('ok')).listen(4885, '127.0.0.1', () => console.log('multi index.js?http://localhost:4885&sockPath=/sockjs-node'))" })
    const run = await start(b, { name: 'Webpack', start: { mode: 'web', run: 'node dev.js' } })
    assert.match(run.url ?? '', /^http:\/\/localhost:4885/)
    stop(b.key)
    await until(() => run.exit() !== undefined)
  })

  it('reads an address Vite prints in colour', async () => {
    const b = branch({ 'dev.js': "require('http').createServer((q, r) => r.end('ok')).listen(4884, '127.0.0.1', () => console.log('  Local:   http://localhost:\x1b[1m4884\x1b[22m/'))" })
    const run = await start(b, { name: 'Vite', start: { mode: 'web', run: 'node dev.js', port: 4884 } })
    assert.equal(run.url, 'http://localhost:4884/')
    stop(b.key)
    await until(() => run.exit() !== undefined)
  })

  it('waits for the address a framework prints when there is no port to watch', async () => {
    const b = branch({ 'dev.js': `require('http').createServer((q, r) => r.end('ok')).listen(4881, '127.0.0.1', () => console.log('  ➜  Local:   http://localhost:4881/'))` })
    const run = await start(b, { name: 'Vite', start: { mode: 'web', run: 'node dev.js' } })
    assert.equal(run.url, 'http://localhost:4881/')
    stop(b.key)
    await until(() => run.exit() !== undefined)
  })

  it("starts in the start's folder, and says when the sources have none (Responsively's desktop-app)", async () => {
    const b = branch()
    mkdirSync(join(checkoutDir(app.id, b.key), 'desktop-app'))
    writeFileSync(join(checkoutDir(app.id, b.key), 'desktop-app', 'dev.js'), `require('http').createServer((q, r) => r.end('ok')).listen(4882, '127.0.0.1', () => console.log('  Local: http://localhost:4882/'))`)
    const run = await start(b, { name: 'Sub', start: { mode: 'web', run: 'node dev.js', cwd: 'desktop-app' } })
    assert.equal(run.url, 'http://localhost:4882/')
    stop(b.key)
    await until(() => run.exit() !== undefined)
    await assert.rejects(start(b, { name: 'Sub', start: { mode: 'web', run: 'node dev.js', cwd: 'app' } }), /The start's folder, app, is not in the sources/)
  })

  it('can be cancelled while it waits, killing what it started', async () => {
    const b = branch({ 'silent.js': `require('fs').writeFileSync('pid', String(process.pid)); setInterval(() => {}, 1000)` })
    const controller = new AbortController()
    const launching = start(b, { name: 'Silent', start: { mode: 'web', run: 'node silent.js' } }, controller.signal)

    const pidFile = join(checkoutDir(app.id, b.key), 'pid')
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf-8') !== '')
    const pid = Number(readFileSync(pidFile, 'utf-8'))

    controller.abort()
    await assert.rejects(launching, /stopped/)
    await until(() => !isAlive(pid))
  })

  it('starts nothing once its job is cancelled', async () => {
    const controller = new AbortController()
    controller.abort()
    const within = <T>(p: Promise<T>): Promise<T> =>
      Promise.race([p, new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('still launching')), 10_000).unref())])

    const desk = branch({ 'index.js': "require('fs').writeFileSync('started', '')" })
    await assert.rejects(
      within(launch(app, desk, { name: 'Desk', start: { mode: 'electron' } }, { electronBinary: process.execPath }, { pathDirs: [] },
        new BranchLog(app.id, desk.key), controller.signal, () => {})),
      { name: 'AbortError' }
    )
    assert.equal(isRunning(desk.key), false)

    const web = branch({ 'silent.js': "require('fs').writeFileSync('started', ''); setInterval(() => {}, 1000)" })
    await assert.rejects(within(start(web, { name: 'Silent', start: { mode: 'web', run: 'node silent.js' } }, controller.signal)), { name: 'AbortError' })
    assert.equal(isRunning(web.key), false)
    await new Promise((resolve) => setTimeout(resolve, 1000))
    for (const b of [desk, web]) assert.equal(existsSync(join(checkoutDir(app.id, b.key), 'started')), false)
  })

  it('refuses a fixed port another program answers on, rather than opening its page', async () => {
    const holder = createServer()
    await new Promise<void>((resolve) => holder.listen(4890, '127.0.0.1', resolve))
    try {
      const b = branch({ 'server.js': server })
      await assert.rejects(
        start(b, { name: 'Fixed', start: { mode: 'web', run: 'node server.js 4890', port: 4890 } }),
        /^Error: Port 4890 is already in use by another program: close it, then start again\.$/
      )
      assert.equal(isRunning(b.key), false)
    } finally {
      await new Promise((resolve) => holder.close(resolve))
    }
  })

  it('runs a command application with its output going straight to the log file', async () => {
    const b = branch()
    const run = await start(b, { name: 'Cmd', start: { mode: 'command', run: `node -e "console.log('hello from the app')"` } })
    await until(() => run.exit() !== undefined)
    assert.equal(run.exit(), 0)
    assert.match(await run.log.fileTail(), /hello from the app/)
  })

  it('tells how to find a detached application again after a restart', async () => {
    const b = branch()
    const run = await start(b, { name: 'Cmd', start: { mode: 'command', run: 'node -e "setInterval(() => {}, 1000)"' } })
    try {
      assert.equal(run.detached?.image, basename(process.execPath).toLowerCase())
      assert.ok(isAlive(run.detached!.pid))
    } finally {
      stop(b.key)
      await until(() => run.exit() !== undefined)
    }
  })

  it('takes a command ending in error within its first seconds for a start that failed', async () => {
    const b = branch()
    await assert.rejects(
      start(b, { name: 'Cmd', start: { mode: 'command', run: 'node -e "process.exit(4)"' } }),
      new RegExp(`^Error: The application stopped \\(code 4\\) within ${EARLY_EXIT_MS / 1000} seconds of its start\\.$`)
    )
    assert.equal(isRunning(b.key), false)
  })

  it('points isolated and shared variables at their folders', async () => {
    const b = branch({ 'env.js': 'console.log(JSON.stringify({ home: process.env.APP_HOME, models: process.env.MODELS }))' })
    const run = await start(b, {
      name: 'Env',
      start: { mode: 'command', run: 'node env.js' },
      isolate: [{ env: 'APP_HOME', dir: 'home' }],
      share: [{ path: 'models', env: 'MODELS' }]
    })
    await until(() => run.exit() !== undefined)

    const line = (await run.log.fileTail()).split('\n').find((l) => l.includes('"home"'))
    const env = JSON.parse(line ?? '{}') as { home?: string; models?: string }
    assert.equal(env.home, join(branchDataDir(app.id, b.key), 'home'))
    assert.ok(existsSync(env.home!))
    assert.equal(env.models, appShared(app.id, 'models'))
  })

  it('refuses to start with a chosen folder that is gone, rather than making it anew, empty', async () => {
    const b = branch()
    const manifest: Manifest = {
      name: 'Folders',
      start: { mode: 'command', run: 'node -e "0"' },
      folders: [{ id: 'extensions', label: 'Extensions', own: '{shared}/extensions', use: 'own' }],
      seed: [{ path: 'settings.json', json: { ext: '{folder:extensions}' }, merge: true }]
    }
    const unplugged = join(data, 'unplugged-drive', 'extensions')
    const log = new BranchLog(app.id, b.key)
    await assert.rejects(
      launch({ ...app, folders: { extensions: unplugged } }, b, manifest, {}, toolchain, log, new AbortController().signal, () => {}),
      /The Extensions folder you chose, .*unplugged-drive.*, is not there/
    )
    assert.equal(isRunning(b.key), false)
  })

  it('places the seeds in the data folder before the application starts', async () => {
    const b = branch({ 'read.js': "console.log('seeded ' + require('fs').readFileSync(process.argv[2], 'utf-8'))" })
    const settings = join(branchDataDir(app.id, b.key), 'settings.json')
    const run = await start(b, {
      name: 'Seeded',
      start: { mode: 'command', run: `node read.js "${settings}"` },
      seed: [{ path: 'settings.json', json: { home: '{data}', ext: '{short}/ext' } }]
    })
    await until(() => run.exit() !== undefined)
    assert.equal(run.exit(), 0)
    assert.match(await run.log.fileTail(), /seeded \{/)
    // The short folder is claimed by the profile and application using it.
    assert.deepEqual(JSON.parse(readFileSync(shortOwnerPath(shortDir(app.id)), 'utf-8')), { root: data, appId: app.id })
  })
})

describe('launch of an Electron application', () => {
  /** Node plays Electron: it preloads `-r` modules before the script, as Electron's default app does. */
  async function launchDesktop(appPath: string): Promise<{ b: Branch; tail: string; logPath: string }> {
    process.env.TRYMYDEV_APP_PATH = appPath
    try {
      const b = branch({ 'index.js': "console.log('application ' + process.argv.slice(2).join(' '))" })
      const log = new BranchLog(app.id, b.key)
      let code: number | null | undefined
      await launch(
        app,
        b,
        { name: 'Desk', start: { mode: 'electron' } },
        { electronBinary: process.execPath },
        { pathDirs: [] },
        log,
        new AbortController().signal,
        (c) => (code = c)
      )
      await until(() => code !== undefined)
      assert.equal(code, 0)
      return { b, tail: await log.fileTail(), logPath: log.path }
    } finally {
      delete process.env.TRYMYDEV_APP_PATH
    }
  }

  it('preloads the overlay before the application, and tells it what to show', async () => {
    const appPath = join(data, 'launcher')
    mkdirSync(join(appPath, 'out', 'main'), { recursive: true })
    writeFileSync(join(appPath, 'out', 'main', 'inject.js'), "console.log('preloaded ' + process.env.TRYMYDEV_OVERLAY)")

    const { b, tail, logPath } = await launchDesktop(appPath)
    const preloaded = tail.split('\n').find((line) => line.startsWith('preloaded '))
    assert.ok(preloaded, tail)
    assert.ok(tail.indexOf('preloaded ') < tail.indexOf('application '))
    assert.deepEqual(JSON.parse(preloaded.slice('preloaded '.length)), {
      page: join(appPath, 'out', 'renderer', 'overlay.html'),
      preload: join(appPath, 'out', 'preload', 'overlay.js'),
      label: `Desk · ${b.ref}`,
      settings: join(data, 'apps', app.id, 'overlay.json'),
      report: { source: `o/r · ${b.ref}`, log: logPath }
    })
    assert.match(tail, /application --user-data-dir=/)
  })

  it('starts the application as it is when the tools overlay is switched off', async () => {
    const appPath = join(data, 'launcher-off')
    mkdirSync(join(appPath, 'out', 'main'), { recursive: true })
    writeFileSync(join(appPath, 'out', 'main', 'inject.js'), "console.log('preloaded ' + process.env.TRYMYDEV_OVERLAY)")
    setPreference('overlay', false)
    try {
      const { tail } = await launchDesktop(appPath)
      assert.ok(!tail.includes('preloaded'), tail)
      assert.match(tail, /tools overlay switched off in Settings/)
      assert.match(tail, /application --user-data-dir=/)
    } finally {
      setPreference('overlay', true)
    }
  })

  it('still starts the application when the overlay is not built', async () => {
    const appPath = join(data, 'unbuilt')
    mkdirSync(appPath, { recursive: true })
    const { tail } = await launchDesktop(appPath)
    assert.match(tail, /no overlay: .*inject\.js is missing/)
    assert.match(tail, /application --user-data-dir=/)
  })

  it("stops an application whose main script threw, instead of counting Electron's error dialog as running", async () => {
    // Electron's default app prints this, then shows its dialog and waits: played by a process that waits.
    const b = branch({
      'index.js': `console.error(${JSON.stringify(LOAD_ERROR)}); console.error("Error: Cannot find module '@electron-toolkit/utils'"); setInterval(() => {}, 1000)`
    })
    const log = new BranchLog(app.id, b.key)
    await assert.rejects(
      launch(app, b, { name: 'Desk', start: { mode: 'electron' } }, { electronBinary: process.execPath }, { pathDirs: [] }, log,
        new AbortController().signal, () => {}),
      /^Error: The application failed to load: Error: Cannot find module '@electron-toolkit\/utils'$/
    )
    assert.equal(isRunning(b.key), false)
  })

  it('follows the process an application relaunched itself into, and stops that one (mockoon hot reload)', async () => {
    const appPath = join(data, 'relauncher')
    mkdirSync(join(appPath, 'out', 'main'), { recursive: true })
    // Plays inject.js and Electron together: note the relaunch, start the next process, exit 0.
    const next = "setTimeout(() => require('fs').writeFileSync(process.env.TRYMYDEV_RELAUNCH, JSON.stringify({ pid: process.pid })), 500); setInterval(() => {}, 1000)"
    writeFileSync(
      join(appPath, 'out', 'main', 'inject.js'),
      `const fs = require('fs'); fs.writeFileSync(process.env.TRYMYDEV_RELAUNCH, JSON.stringify({ relaunching: process.pid }));
require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(next)}], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
process.exit(0)`
    )
    process.env.TRYMYDEV_APP_PATH = appPath
    try {
      const b = branch({ 'index.js': '' })
      const log = new BranchLog(app.id, b.key)
      const codes: Array<number | null> = []
      await launch(app, b, { name: 'Desk', start: { mode: 'electron' } }, { electronBinary: process.execPath }, { pathDirs: [] }, log,
        new AbortController().signal, (c) => codes.push(c))
      await until(async () => /following PID \d+/.test(await log.fileTail()))
      const pid = Number(/following PID (\d+)/.exec(await log.fileTail())![1])
      assert.equal(isRunning(b.key), true)
      assert.deepEqual(codes, [])

      stop(b.key)
      await until(() => codes.length > 0)
      assert.deepEqual(codes, [null], 'stopped on purpose is no crash')
      assert.equal(isRunning(b.key), false)
      assert.equal(isAlive(pid), false)
    } finally {
      delete process.env.TRYMYDEV_APP_PATH
    }
  })

  it('does not follow a PID the branch names that is not its relaunch (Stop would kill it)', async () => {
    const appPath = join(data, 'liar')
    mkdirSync(join(appPath, 'out', 'main'), { recursive: true })
    // Names a process of the same executable started before the launch: TryMyDev or the tester's editor in real
    // life. Older than the start-time slack, whatever ran before this test.
    const victim = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
    await new Promise((r) => setTimeout(r, 2_000))
    writeFileSync(
      join(appPath, 'out', 'main', 'inject.js'),
      `const fs = require('fs'); fs.writeFileSync(process.env.TRYMYDEV_RELAUNCH, JSON.stringify({ relaunching: process.pid }));
const next = "setTimeout(() => require('fs').writeFileSync(process.env.TRYMYDEV_RELAUNCH, JSON.stringify({ pid: ${victim.pid} })), 500)";
require('child_process').spawn(process.execPath, ['-e', next], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
process.exit(0)`
    )
    process.env.TRYMYDEV_APP_PATH = appPath
    try {
      const b = branch({ 'index.js': '' })
      const log = new BranchLog(app.id, b.key)
      const codes: Array<number | null> = []
      await launch(app, b, { name: 'Desk', start: { mode: 'electron' } }, { electronBinary: process.execPath }, { pathDirs: [] }, log,
        new AbortController().signal, (c) => codes.push(c))
      await until(() => codes.length > 0)
      assert.deepEqual(codes, [0])
      assert.match(await log.fileTail(), new RegExp(`named PID ${victim.pid} as its relaunch.*not followed`))
      assert.equal(isRunning(b.key), false)
      assert.equal(isAlive(victim.pid!), true, 'Stop would have killed it')
    } finally {
      victim.kill()
      delete process.env.TRYMYDEV_APP_PATH
    }
  })
})

describe('isSuccessor', () => {
  it('refuses a PID that is not a new process of the launched Electron', async () => {
    const image = basename(process.execPath).toLowerCase()
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
    try {
      let startedAt: number | undefined
      await until(async () => (startedAt = await processStartTime(child.pid!)) !== undefined)
      const since = startedAt! - 5_000
      assert.ok(await isSuccessor(child.pid!, image, since), 'a fresh process of that executable')
      assert.equal(await isSuccessor(child.pid!, 'electron.exe', since), undefined, 'another executable')
      assert.equal(await isSuccessor(child.pid!, image, startedAt! + 10_000), undefined, 'started before (TryMyDev, the editor)')
      assert.equal(await isSuccessor(0x7ffffff0, image, since), undefined, 'not running')
    } finally {
      child.kill()
    }
  })
})

describe('relaunchedPid', () => {
  it('waits for a PID other than the one that asked, and gives up', async () => {
    const file = join(data, 'relaunch.json')
    writeFileSync(file, JSON.stringify({ relaunching: 10 }))
    setTimeout(() => writeFileSync(file, JSON.stringify({ pid: 11 })), 300)
    assert.equal(await relaunchedPid(file, 10), 11)
    writeFileSync(file, 'not json')
    assert.equal(await relaunchedPid(file, 11, 400), undefined)
    writeFileSync(file, JSON.stringify({ pid: 11 }))
    assert.equal(await relaunchedPid(file, 11, 400), undefined, 'the one that asked is not its own successor')
  })
})

describe('loadError', () => {
  it('reads the error Electron printed after an application threw while loading', () => {
    assert.equal(loadError(`start
${LOAD_ERROR}

Error: boom
    at main.js:1`), 'Error: boom')
    assert.equal(loadError('Error: boom'), undefined, "an error printed later is the application's own")
  })
})

describe('adopt', () => {
  it('shows a surviving application as running, stops it, and notices it is gone', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    })
    await until(() => child.pid !== undefined)
    let gone = false
    adopt('adopted-00000000', child.pid!, () => {
      gone = true
    })
    assert.equal(isRunning('adopted-00000000'), true)

    stop('adopted-00000000')
    await until(() => gone, 10_000)
    assert.equal(isRunning('adopted-00000000'), false)
    assert.equal(isAlive(child.pid!), false)
  })
})

describe('expoUrl', () => {
  it('keeps the address Expo printed, else builds it from a private address of this computer', () => {
    assert.equal(expoUrl('exp://192.168.1.20:8082', 8082), 'exp://192.168.1.20:8082')
    assert.match(expoUrl('http://localhost:8082', 8082), /^exp:\/\/[\d.]+:8082$/)
  })
})

describe('reportSource', () => {
  it("masks the tester's user folder in a local clone's path", () => {
    const path = join(homedir(), 'code', 'app')
    const source = reportSource({ kind: 'local', path, key: 'k', appId: 'a', addedAt: '' }, { sha: 'abc' }, { path: 'x.log' } as never)
    assert.ok(!source.source.includes(homedir()), source.source)
    assert.match(source.source, /code[\\/]app · working tree$/)
    assert.equal(source.commit, 'abc')
  })
})
