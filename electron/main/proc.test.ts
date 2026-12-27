import assert from 'node:assert/strict'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync
} from 'node:fs'
import { userInfo } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { BranchLog } from './logger'
import { cacheDir, pythonsDir } from './paths'
import {
  buildEnv,
  capture,
  inheritedPath,
  killSteps,
  killTree,
  processImage,
  processStartTime,
  run,
  splitCommand,
  startProcess,
  uvPipArgs,
  type RunContext
} from './proc'
import { ensurePythonShims, ensureShims } from './runtimes/shim'
import { cleanup, isAlive, tempDir, until, useUserData } from './testing'

describe('splitCommand', () => {
  it('splits on spaces and collapses repeated ones', () => {
    assert.deepEqual(splitCommand('  npm   run  build '), ['npm', 'run', 'build'])
  })

  it('keeps quoted spaces and strips the quotes', () => {
    assert.deepEqual(splitCommand(`uv venv "C:\\Program Files\\venv" --python 'a b'`), [
      'uv',
      'venv',
      'C:\\Program Files\\venv',
      '--python',
      'a b'
    ])
  })

  it('keeps one kind of quote inside the other', () => {
    assert.deepEqual(splitCommand(`node -p "require('electron')"`), ['node', '-p', "require('electron')"])
  })

  it('passes shell syntax through as plain arguments', () => {
    assert.deepEqual(splitCommand('echo a && rm -rf / | x'), ['echo', 'a', '&&', 'rm', '-rf', '/', '|', 'x'])
  })

  it('rejects an unbalanced quote', () => {
    assert.throws(() => splitCommand('node -e "oops'), /Unbalanced quote/)
  })
})

describe('uvPipArgs', () => {
  it("compares every index, as pip does, when the command adds one", () => {
    assert.deepEqual(uvPipArgs(['install', 'torch', '--extra-index-url', 'https://x/cu130'], 'py'), [
      'pip', 'install', 'torch', '--extra-index-url', 'https://x/cu130', '--index-strategy', 'unsafe-best-match', '--python', 'py'
    ])
  })
  it('leaves a single index and a chosen strategy alone', () => {
    assert.deepEqual(uvPipArgs(['install', '-r', 'r.txt'], 'py'), ['pip', 'install', '-r', 'r.txt', '--python', 'py'])
    const chosen = ['install', '--extra-index-url=https://x', '--index-strategy=first-index']
    assert.deepEqual(uvPipArgs(chosen, 'py'), ['pip', ...chosen, '--python', 'py'])
  })
})

describe('buildEnv', () => {
  it("keeps the tester's PATH short: no folder twice, none that is gone", () => {
    const here = process.cwd()
    const again = process.platform === 'win32' ? `${here.toUpperCase()}\\` : here
    const gone = join(here, 'no-such-folder-of-a-removed-program')
    assert.deepEqual(inheritedPath([here, gone, again, '', 'relative-bin', `"${here}"`].join(delimiter)), [here, 'relative-bin'])
  })

  it('puts System32 before Unix tools a Git Bash put first: GNU tar reads C:\\ as a host', { skip: process.platform !== 'win32' }, () => {
    const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
    const unix = process.cwd()
    assert.deepEqual(inheritedPath([unix, `${system}\\`].join(delimiter)), [`${system}\\`, unix])
  })

  it("puts vswhere's folder on PATH, last, where Visual Studio is installed", () => {
    const installer = join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer')
    const installed = process.platform === 'win32' && existsSync(join(installer, 'vswhere.exe'))
    const dirs = (buildEnv({ toolchain: { pathDirs: [] }, cwd: '.', log: undefined as never }).PATH ?? '').split(delimiter)
    assert.equal(dirs.at(-1) === installer, installed)
  })

  it("puts the environment's Scripts folder first and names the interpreter for the python3 wrapper", () => {
    const venv = join(process.cwd(), 'venv', 'Scripts', 'python.exe')
    const env = buildEnv({ toolchain: { pathDirs: [process.cwd()], venvPython: venv }, cwd: '.', log: undefined as never })
    assert.equal(env.PATH?.split(delimiter)[0], dirname(venv))
    assert.equal(env.TRYMYDEV_PYTHON, venv)
  })

  it('writes a python3 wrapper on Windows, where the name opens the Store', { skip: process.platform !== 'win32' }, async () => {
    const before = process.env.TRYMYDEV_USER_DATA
    const data = useUserData()
    try {
      const [dir] = await ensurePythonShims()
      assert.match(readFileSync(join(dir, 'python3.cmd'), 'utf-8'), /^@echo off\r\n"%TRYMYDEV_PYTHON%" %\*\r\n$/)
    } finally {
      if (before === undefined) delete process.env.TRYMYDEV_USER_DATA
      else process.env.TRYMYDEV_USER_DATA = before
      await cleanup(data)
    }
  })

  it('puts the toolchain first on PATH, lets extra variables win, never runs Electron as Node', () => {
    process.env.ELECTRON_RUN_AS_NODE = '1'
    try {
      const env = buildEnv({
        toolchain: { pathDirs: ['/first', '/second'], env: { SHARED: 'manifest', ONLY: 'manifest' } },
        cwd: '.',
        log: undefined as never,
        extraEnv: { SHARED: 'isolate' }
      })
      assert.ok(env.PATH?.startsWith(`/first${delimiter}/second${delimiter}`))
      assert.equal(env.SHARED, 'isolate')
      assert.equal(env.ONLY, 'manifest')
      assert.equal(env.ELECTRON_RUN_AS_NODE, undefined)
      assert.equal(env.Path, undefined)
    } finally {
      delete process.env.ELECTRON_RUN_AS_NODE
    }
  })

  it('keeps downloads in the store and ignores an environment the tester activated', () => {
    process.env.VIRTUAL_ENV = 'C:\\somewhere\\.venv'
    try {
      const env = buildEnv({ toolchain: { pathDirs: [] }, cwd: '.', log: undefined as never })
      assert.equal(env.UV_CACHE_DIR, cacheDir('uv'))
      assert.equal(env.PIP_CACHE_DIR, cacheDir('pip'))
      assert.equal(env.npm_config_cache, cacheDir('npm'))
      assert.equal(env.electron_config_cache, cacheDir('electron'))
      assert.equal(env.UV_PYTHON_INSTALL_DIR, pythonsDir())
      assert.equal(env.UV_PYTHON_PREFERENCE, 'only-managed')
      assert.equal(env.VIRTUAL_ENV, undefined)
      // Turborepo would hand its tasks none of the above.
      assert.equal(env.TURBO_ENV_MODE, 'loose')
      assert.equal(env.NX_DAEMON, 'false', 'no Nx daemon outlives a stopped branch')
      assert.equal(env.NX_CACHE_DIRECTORY, '.nx/cache', "a fork's Nx cache is never shared with the official branch")
      assert.equal(env.npm_config_python, undefined, "node-gyp's own lookup unless node-sass needs ours")
      const gyp = buildEnv({ toolchain: { pathDirs: [], gypPython: 'C:\\py311\\python.exe' }, cwd: '.', log: undefined as never })
      assert.equal(gyp.npm_config_python, 'C:\\py311\\python.exe')
      assert.equal(env.BROWSER, 'none', 'a dev server opens no browser beside our window')
      assert.equal(env.TRUST_STORES, 'none', 'mkcert -install adds no root authority to the tester’s trust stores')
      assert.match(env.CAROOT ?? '', /mkcert$/)
    } finally {
      delete process.env.VIRTUAL_ENV
    }
  })

  it('lets a manifest override a cache location', () => {
    const env = buildEnv({ toolchain: { pathDirs: [], env: { UV_CACHE_DIR: 'D:\\uv' } }, cwd: '.', log: undefined as never })
    assert.equal(env.UV_CACHE_DIR, 'D:\\uv')
  })

  it("leaves out the tester's own tool settings, which would make installs differ between machines", () => {
    const settings = {
      NODE_OPTIONS: '--require C:\\hook.js',
      NODE_ENV: 'production',
      npm_config_ignore_scripts: 'true',
      NPM_CONFIG_OMIT: 'dev',
      PYTHONPATH: 'C:\\lib',
      PYTHONHOME: 'C:\\Python39',
      PIP_USER: '1',
      UV_NO_MANAGED_PYTHON: '1',
      CONDA_DEFAULT_ENV: 'base',
      NoDefaultCurrentDirectoryInExePath: '1',
      ELECTRON_MIRROR: 'https://mirror.example/electron/',
      npm_config_registry: 'https://registry.example/'
    }
    Object.assign(process.env, settings)
    try {
      const env = buildEnv({ toolchain: { pathDirs: [], env: { NODE_ENV: 'development' } }, cwd: '.', log: undefined as never })
      for (const name of ['NODE_OPTIONS', 'npm_config_ignore_scripts', 'NPM_CONFIG_OMIT', 'PYTHONPATH', 'PYTHONHOME', 'PIP_USER', 'UV_NO_MANAGED_PYTHON', 'CONDA_DEFAULT_ENV', 'NoDefaultCurrentDirectoryInExePath']) {
        assert.equal(env[name], undefined, name)
      }
      assert.equal(env.NODE_ENV, 'development', 'set by the manifest')
      assert.equal(env.ELECTRON_MIRROR, 'https://mirror.example/electron/', 'a mirror is how downloads work there')
      assert.equal(env.npm_config_registry, 'https://registry.example/')
      assert.equal(env.PYTHONUTF8, '1')
      assert.equal(env.PYTHONUNBUFFERED, '1')
      assert.equal(env.PYTHONNOUSERSITE, '1')
      assert.equal(env.NODE_USE_SYSTEM_CA, '1')
    } finally {
      for (const name of Object.keys(settings)) delete process.env[name]
    }
  })

  it('hands the system proxy to the tools, unless the tester set one', () => {
    const saved = Object.fromEntries(
      Object.keys(process.env).filter((k) => /^(https?|all|no)_proxy$/i.test(k)).map((k) => [k, process.env[k]])
    )
    for (const name of Object.keys(saved)) delete process.env[name]
    try {
      const proxied = buildEnv({ toolchain: { pathDirs: [], proxy: 'http://proxy.corp:8080' }, cwd: '.', log: undefined as never })
      assert.equal(proxied.HTTPS_PROXY, 'http://proxy.corp:8080')
      assert.equal(proxied.HTTP_PROXY, 'http://proxy.corp:8080')
      assert.equal(proxied.NO_PROXY, 'localhost,127.0.0.1,::1')
      assert.equal(proxied.ELECTRON_GET_USE_PROXY, '1')

      process.env.HTTPS_PROXY = 'http://mine:3128'
      const own = buildEnv({ toolchain: { pathDirs: [], proxy: 'http://proxy.corp:8080' }, cwd: '.', log: undefined as never })
      assert.equal(own.HTTPS_PROXY, 'http://mine:3128')
      assert.equal(own.HTTP_PROXY, undefined)

      const direct = buildEnv({ toolchain: { pathDirs: [] }, cwd: '.', log: undefined as never })
      assert.equal(direct.ELECTRON_GET_USE_PROXY, undefined)
    } finally {
      delete process.env.HTTPS_PROXY
      Object.assign(process.env, saved)
    }
  })
})

describe('buildEnv — mobile', () => {
  it("drops the tester's own JDK and SDK, and points the tools at TryMyDev's", () => {
    const settings = { JAVA_HOME: 'C:\\Program Files\\Java\\jdk-8', ANDROID_HOME: 'C:\\Android', GRADLE_OPTS: '-Xmx64m', FLUTTER_ROOT: 'C:\\flutter' }
    Object.assign(process.env, settings)
    try {
      const bare = buildEnv({ toolchain: { pathDirs: [] }, cwd: '.', log: undefined as never })
      for (const name of Object.keys(settings)) assert.equal(bare[name], undefined, name)
      const env = buildEnv({
        toolchain: { pathDirs: [], java: { id: 'jdk-17', home: 'J', bin: 'J/bin/java' }, androidSdk: 'S', flutter: { id: 'flutter-3', root: 'F' } },
        cwd: '.',
        log: undefined as never
      })
      assert.equal(env.JAVA_HOME, 'J')
      assert.equal(env.ANDROID_HOME, 'S')
      assert.equal(env.ANDROID_SDK_ROOT, 'S')
      assert.equal(env.GRADLE_USER_HOME, cacheDir('gradle'))
      assert.equal(env.PUB_CACHE, cacheDir('pub'))
      assert.equal(env.FLUTTER_ROOT, 'F')
      assert.equal(env.FLUTTER_SUPPRESS_ANALYTICS, 'true')
    } finally {
      for (const name of Object.keys(settings)) delete process.env[name]
    }
  })
})

describe('what reaches an application', () => {
  let data: string
  let work: string

  before(() => {
    data = useUserData()
    work = tempDir()
  })
  after(() => cleanup(work, data))

  it("keeps the tester's credentials from it, unless told to pass one", () => {
    const variables = {
      GITHUB_TOKEN: 'secret',
      OPENAI_API_KEY: 'secret',
      AWS_SECRET_ACCESS_KEY: 'secret',
      DB_PASSWORD: 'secret',
      GITLAB_PAT: 'secret',
      SMTP_PASS: 'secret',
      SENTRY_DSN: 'secret',
      DATABASE_URL: 'postgres://app:secret@db.internal/app',
      https_proxy: 'http://user:pass@proxy.corp:8080',
      HF_TOKEN: 'needed',
      TOKENIZERS_PARALLELISM: 'false',
      HF_HOME: 'D:\\hf',
      SSH_AUTH_SOCK: 'sock',
      TRYMYDEV_PASS_ENV: 'hf_token'
    }
    Object.assign(process.env, variables)
    try {
      const env = buildEnv({
        toolchain: { pathDirs: [], env: { MANIFEST_TOKEN: 'set by the manifest' } },
        cwd: '.',
        log: undefined as never
      })
      for (const name of ['GITHUB_TOKEN', 'OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'DB_PASSWORD', 'GITLAB_PAT', 'SMTP_PASS', 'SENTRY_DSN', 'DATABASE_URL']) {
        assert.equal(env[name], undefined, name)
      }
      assert.equal(env.https_proxy ?? env.HTTPS_PROXY, 'http://user:pass@proxy.corp:8080', 'a proxy keeps its password')
      assert.equal(env.HF_TOKEN, 'needed', 'named in TRYMYDEV_PASS_ENV')
      assert.equal(env.TOKENIZERS_PARALLELISM, 'false')
      assert.equal(env.HF_HOME, 'D:\\hf')
      assert.equal(env.SSH_AUTH_SOCK, undefined, "the tester's SSH agent would sign for a branch's scripts")
      assert.equal(env.MANIFEST_TOKEN, 'set by the manifest')
    } finally {
      for (const name of Object.keys(variables)) delete process.env[name]
    }
  })

  it('passes shell characters to a .cmd file as text, never as commands', { skip: process.platform !== 'win32' }, async () => {
    const tool = join(work, 'echo-args.cmd')
    writeFileSync(tool, '@echo args: %*\r\n')
    const ctx: RunContext = { toolchain: { pathDirs: [] }, cwd: work, log: new BranchLog('app', 'cmd') }

    const out = await capture(`"${tool}" harmless&whoami "two words|more"`, ctx)
    const lines = out.trim().split(/\r?\n/)
    assert.equal(lines.length, 1, out)
    assert.match(lines[0], /harmless&whoami/)
    assert.match(lines[0], /two words\|more/)
    assert.ok(!out.toLowerCase().includes(userInfo().username.toLowerCase()), 'whoami must not have run')
  })
})

describe('running commands', () => {
  let data: string
  let work: string
  let fakeNode: string
  let ctx: RunContext

  const waitForPid = async (file: string): Promise<number> => {
    await until(() => existsSync(file) && readFileSync(file, 'utf-8') !== '')
    return Number(readFileSync(file, 'utf-8'))
  }

  before(() => {
    data = useUserData()
    work = tempDir()
    fakeNode = join(work, process.platform === 'win32' ? 'toolchain-node.exe' : 'toolchain-node')
    try {
      linkSync(process.execPath, fakeNode)
    } catch {
      copyFileSync(process.execPath, fakeNode)
    }
    writeFileSync(
      join(work, 'child.js'),
      `require('fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000)`
    )
    writeFileSync(
      join(work, 'parent.js'),
      `require('child_process').spawn(process.execPath, [require('path').join(__dirname, 'child.js'), process.argv[2]], { stdio: 'ignore', windowsHide: true })
setInterval(() => {}, 1000)`
    )
    ctx = {
      toolchain: { pathDirs: [], node: { id: 'test', bin: fakeNode, dir: dirname(fakeNode) } },
      cwd: work,
      log: new BranchLog('app', 'proc')
    }
  })

  after(() => cleanup(work, data))

  it("runs the project's own Gradle wrapper, written either way, and answers a tool that asks", async () => {
    const wrapper = process.platform === 'win32' ? 'gradlew.bat' : 'gradlew'
    const body =
      process.platform === 'win32'
        ? '@echo off\r\nset /p answer=\r\necho wrapper %~1 %answer%\r\n'
        : '#!/bin/sh\nread answer\necho wrapper $1 $answer\n'
    writeFileSync(join(work, wrapper), body, { mode: 0o755 })
    assert.equal((await capture('./gradlew assembleDebug', { ...ctx, input: 'yes\n' })).trim(), 'wrapper assembleDebug yes')
    assert.equal((await capture('gradlew build', { ...ctx, input: 'y\n' })).trim(), 'wrapper build y')
  })

  it('maps node onto the runtime of the toolchain, not the one on PATH', async () => {
    // Resolved on both sides: macOS reaches its temporary folder through /private.
    assert.equal(realpathSync((await capture('node -p process.execPath', ctx)).trim()), realpathSync(fakeNode))
  })

  it('runs npm through the npm shipped with TryMyDev', async () => {
    assert.match((await capture('npm --version', ctx)).trim(), /^\d+\.\d+\.\d+$/)
  })

  it('reports the exit code and the log tail of a failing command', async () => {
    await assert.rejects(
      run(`node -e "console.log('before failing'); process.exit(3)"`, ctx),
      /exit code 3[\s\S]*before failing/
    )
  })

  it('finds a .cmd tool on the system PATH, which spawn alone cannot', { skip: process.platform !== 'win32' }, async () => {
    const bin = tempDir()
    writeFileSync(join(bin, 'tmd-hello.cmd'), '@echo hello from cmd\r\n')
    const previous = process.env.PATH
    process.env.PATH = `${bin}${delimiter}${previous}`
    try {
      assert.equal((await capture('tmd-hello', ctx)).trim(), 'hello from cmd')
    } finally {
      process.env.PATH = previous
      await cleanup(bin)
    }
  })

  it('finds an executable on the system PATH', { skip: process.platform === 'win32' }, async () => {
    const bin = tempDir()
    writeFileSync(join(bin, 'tmd-hello'), '#!/bin/sh\necho hello from sh\n')
    chmodSync(join(bin, 'tmd-hello'), 0o755)
    const previous = process.env.PATH
    process.env.PATH = `${bin}${delimiter}${previous}`
    try {
      assert.equal((await capture('tmd-hello', ctx)).trim(), 'hello from sh')
    } finally {
      process.env.PATH = previous
      await cleanup(bin)
    }
  })

  it('kills a process together with the processes it started', async () => {
    const pidFile = join(work, 'killed.pid')
    const parent = startProcess(`node parent.js "${pidFile}"`, ctx)
    const grandchild = await waitForPid(pidFile)
    assert.ok(isAlive(grandchild))

    const closed = new Promise((resolve) => parent.once('close', resolve))
    killTree(parent)
    await closed
    await until(() => !isAlive(grandchild))
  })

  it('kills a process tree by PID alone, for an application found again after a restart', async () => {
    const pidFile = join(work, 'by-pid.pid')
    const parent = startProcess(`node parent.js "${pidFile}"`, ctx)
    const grandchild = await waitForPid(pidFile)

    const closed = new Promise((resolve) => parent.once('close', resolve))
    killTree(parent.pid!)
    await closed
    await until(() => !isAlive(grandchild))
  })

  it('takes the whole process tree down when a job is cancelled', async () => {
    const pidFile = join(work, 'cancelled.pid')
    const controller = new AbortController()
    const running = run(`node parent.js "${pidFile}"`, { ...ctx, signal: controller.signal })
    const grandchild = await waitForPid(pidFile)

    controller.abort()
    await assert.rejects(running, /Command failed/)
    await until(() => !isAlive(grandchild))
  })

  it('kills a command at once when its job was cancelled before it started', async () => {
    const pidFile = join(work, 'precancelled.pid')
    const controller = new AbortController()
    controller.abort()
    const running = run(`node child.js "${pidFile}"`, { ...ctx, signal: controller.signal })
    const timeout = new Promise((_resolve, reject) => setTimeout(() => reject(new Error('still running')), 10_000).unref())
    await assert.rejects(Promise.race([running, timeout]), /Command failed/)
  })

  it('kills the steps still running when TryMyDev quits, never a detached application', async () => {
    const stepPid = join(work, 'step.pid')
    const appPid = join(work, 'detached.pid')
    const step = run(`node parent.js "${stepPid}"`, ctx)
    const fd = openSync(join(work, 'detached.log'), 'a')
    const detached = startProcess(`node child.js "${appPid}"`, ctx, fd)
    closeSync(fd)
    const grandchild = await waitForPid(stepPid)
    const application = await waitForPid(appPid)

    killSteps()
    await assert.rejects(step, /Command failed/)
    await until(() => !isAlive(grandchild))
    try {
      assert.ok(isAlive(application), 'an application meant to outlive TryMyDev')
    } finally {
      killTree(detached)
      await until(() => !isAlive(application))
    }
  })

  it('names the executable behind a PID, and nothing for a PID no one holds', async () => {
    const child = startProcess('node -e "setInterval(() => {}, 1000)"', ctx)
    await until(() => child.pid !== undefined)
    try {
      assert.equal(await processImage(child.pid!), basename(fakeNode).toLowerCase())
    } finally {
      const closed = new Promise((resolve) => child.once('close', resolve))
      killTree(child)
      await closed
    }
    assert.equal(await processImage(child.pid!), undefined)
  })

  it('tells when a process started, and nothing for a PID no one holds', async () => {
    const before = Date.now()
    const child = startProcess('node -e "setInterval(() => {}, 1000)"', ctx)
    await until(() => child.pid !== undefined)
    try {
      const started = await processStartTime(child.pid!)
      assert.ok(started !== undefined && Math.abs(started - before) < 30_000, `started at ${started}, launched at ${before}`)
      // A relaunch is told from an older process within 1.5 s.
      if (process.platform === 'linux') assert.ok(started > before - 500, `started at ${started}, launched at ${before}`)
    } finally {
      const closed = new Promise((resolve) => child.once('close', resolve))
      killTree(child)
      await closed
    }
    assert.equal(await processStartTime(999_999), undefined)
  })

  it(
    'reaches the Node of the toolchain from a batch file when its path has accents, in any code page',
    { skip: process.platform !== 'win32' },
    async () => {
      const dir = join(work, 'Jérôme Ünïcode')
      mkdirSync(dir, { recursive: true })
      const node = join(dir, 'node.exe')
      try {
        linkSync(process.execPath, node)
      } catch {
        copyFileSync(process.execPath, node)
      }
      const shims = await ensureShims('accents', node)
      // cmd.exe reads a batch file in the code page of the console — 850 on a French Windows.
      // The one this test runs in is put back afterwards.
      writeFileSync(
        join(work, 'call-node.cmd'),
        '@echo off\r\nfor /f "tokens=2 delims=:." %%a in (\'chcp\') do set before=%%a\r\nchcp 850 >nul\r\n' +
          'call node -p process.execPath\r\nchcp %before% >nul\r\n'
      )
      const out = await capture(`"${join(work, 'call-node.cmd')}"`, {
        toolchain: { pathDirs: [shims, dir], node: { id: 'accents', bin: node, dir } },
        cwd: work,
        log: new BranchLog('app', 'accents')
      })
      assert.equal(out.trim().split(/\r?\n/).pop(), node)
    }
  )

  it('hands a detached process a file instead of a pipe', async () => {
    const file = join(work, 'app.log')
    const fd = openSync(file, 'a')
    const child = startProcess(`node -e "console.log('straight into the file')"`, ctx, fd)
    closeSync(fd)
    await new Promise((resolve) => child.once('close', resolve))
    assert.match(readFileSync(file, 'utf-8'), /straight into the file/)
  })
})
