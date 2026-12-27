import { execFile, spawn, type ChildProcess } from 'child_process'
import crossSpawn from 'cross-spawn'
import { existsSync } from 'fs'
import { readFile, readlink } from 'fs/promises'
import { basename, delimiter, dirname, extname, isAbsolute, join, sep } from 'path'
import { promisify } from 'util'
import { androidAvdDir, androidUserDir, cacheDir, pythonsDir, shimDir } from './paths'
import { NODE_HOOK_FILE } from './runtimes/no-browser'
import { COREPACK_TOOLS, corepackDir, npmCliPath, npxCliPath } from './runtimes/shim'
import type { BranchLog } from './logger'
import type { NodeRuntime } from './runtimes/node'
import type { PythonRuntime } from './runtimes/python'
import type { JavaRuntime } from './runtimes/java'
import type { FlutterRuntime } from './runtimes/flutter'

const execFileAsync = promisify(execFile)

/**
 * Everything a job needs to run commands, carried by the job itself. Module-level
 * state would break the moment two applications need different runtimes.
 */
export interface Toolchain {
  /** Directories prepended to PATH, in order. */
  pathDirs: string[]
  node?: NodeRuntime
  python?: PythonRuntime
  /** Interpreter of the branch's virtual environment, when it has one. */
  venvPython?: string
  uvBin?: string
  /** The interpreter node-gyp builds with, when the tester's own would not do (node-sass). */
  gypPython?: string
  java?: JavaRuntime
  /** ANDROID_HOME, with its licence accepted. */
  androidSdk?: string
  flutter?: FlutterRuntime
  env?: Record<string, string>
  /** Proxy of the system, for tools that only read HTTPS_PROXY. */
  proxy?: string
}

export interface RunContext {
  toolchain: Toolchain
  cwd: string
  log: BranchLog
  signal?: AbortSignal
  extraEnv?: Record<string, string>
  /** Written to the command's input, then closed: answers to a tool that asks. */
  input?: string
}

/** Splits a command line on spaces, honouring quotes. No shell, no expansion. */
export function splitCommand(line: string): string[] {
  const parts: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null

  for (const char of line.trim()) {
    if (quote) {
      if (char === quote) quote = null
      else current += char
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === ' ') {
      if (current !== '') parts.push(current)
      current = ''
    } else {
      current += char
    }
  }
  if (current !== '') parts.push(current)
  if (quote) throw new Error(`Unbalanced quote in command: ${line}`)
  return parts
}

/**
 * The environment's Scripts folder comes first: a package.json script running `python` must find the packages the
 * install put in the venv, not the bare interpreter beside it.
 */
export function buildPath(toolchain: Toolchain): string {
  const venv = toolchain.venvPython ? [dirname(toolchain.venvPython)] : []
  return [...new Set([...venv, ...toolchain.pathDirs, ...inheritedPath(process.env.PATH ?? ''), ...visualStudioInstaller()])].join(delimiter)
}

const inherited = new Map<string, string[]>()

/**
 * The tester's PATH without its repeats and the folders that are gone. cmd.exe finds no command
 * at all once PATH passes 8191 characters — "'wait-on' is not recognized" — and every nested
 * `npm run` adds a `node_modules/.bin` per parent folder, about 1,000 characters each time four
 * folders down a checkout (insomnia: npm start → npx concurrently → npm run → npx wait-on). On the
 * machine it was measured on, a third of the 2,400 inherited characters were repeats or missing.
 */
export function inheritedPath(path: string): string[] {
  const known = inherited.get(path)
  if (known) return known
  const seen = new Set<string>()
  const kept = path.split(delimiter).filter((entry) => {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1')
    if (!dir) return false
    const id = process.platform === 'win32' ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir
    if (seen.has(id)) return false
    seen.add(id)
    // A relative entry means the command's own folder: kept as it is.
    return !isAbsolute(dir) || existsSync(dir)
  })
  // System32 first, as a fresh Windows has it: Git's `usr\bin` placed before it (Git for Windows'
  // "optional Unix tools", a Git Bash) gives GNU tar, which reads `C:\…` as a remote host — Recordly's
  // postinstall failed with "tar: Cannot connect to C: resolve failed".
  if (process.platform === 'win32') {
    const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32').toLowerCase()
    const at = kept.findIndex((entry) => entry.trim().replace(/^"(.*)"$/, '$1').replace(/[\\/]+$/, '').toLowerCase() === system)
    if (at > 0) kept.unshift(...kept.splice(at, 1))
  }
  inherited.set(path, kept)
  return kept
}

/**
 * vswhere's folder, as a Visual Studio prompt has it. Without it, vcvarsall.bat prints "'vswhere.exe'
 * is not recognized" in the OEM code page into the UTF-16 output setuptools reads (`cmd /u`): every
 * byte after it is shifted, setuptools finds no variable and says "Unable to find a compatible Visual
 * Studio installation" — with two installed (GPT-SoVITS, run from a process without a console).
 */
function visualStudioInstaller(): string[] {
  if (process.platform !== 'win32') return []
  const dir = join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer')
  return existsSync(join(dir, 'vswhere.exe')) ? [dir] : []
}

/** Variables named like credentials. */
const CREDENTIAL =
  /(^|_)(TOKEN|AUTHTOKEN|SECRET|PASSWORD|PASSWD|PASS|PAT|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?|DSN|COOKIE)(_|$)/i
/** A value carrying a user and a password, such as `postgres://user:secret@host/db`. */
const URL_WITH_PASSWORD = /\/\/[^/\s:@]+:[^/\s@]+@/
/** Agents that sign or log in for the tester: a branch's install script would use them as them. */
const AGENTS = new Set(['SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'GPG_AGENT_INFO'])
/** Proxies keep theirs: without it, nothing downloads behind a proxy that asks for one. */
const PROXY = /(^|_)PROXY$/i

/**
 * Settings a tester made for their own work, which change how Node, npm, Python, pip or uv
 * behave: with them, the same branch installs one way here and another way there —
 * NODE_ENV=production skips the build tools, PIP_USER installs outside the environment.
 * A manifest that needs one sets it in `env`.
 */
const MACHINE_SETTINGS = new Set(
  [
    'NODE_OPTIONS',
    'NODE_ENV',
    'NODE_PATH',
    'npm_config_ignore_scripts',
    'npm_config_omit',
    'npm_config_include',
    'npm_config_production',
    'npm_config_global',
    'npm_config_prefix',
    'PYTHONHOME',
    'PYTHONPATH',
    'PYTHONSTARTUP',
    'PYTHONUSERBASE',
    'PIP_USER',
    'PIP_REQUIRE_VIRTUALENV',
    'PIP_TARGET',
    'PIP_PREFIX',
    'UV_PYTHON',
    'UV_SYSTEM_PYTHON',
    'UV_NO_MANAGED_PYTHON',
    'UV_PYTHON_DOWNLOADS',
    // An environment the tester activated is theirs, not the application's.
    'VIRTUAL_ENV',
    'CONDA_PREFIX',
    'CONDA_DEFAULT_ENV',
    'PYENV_VERSION',
    // The tester's own JDK, SDK and caches: a build here would depend on what they installed.
    'JAVA_HOME',
    'JDK_HOME',
    'ANDROID_HOME',
    'ANDROID_SDK_ROOT',
    'ANDROID_USER_HOME',
    'ANDROID_AVD_HOME',
    'ANDROID_EMULATOR_HOME',
    'GRADLE_USER_HOME',
    'GRADLE_OPTS',
    'JAVA_TOOL_OPTIONS',
    'FLUTTER_ROOT',
    'PUB_CACHE',
    // Inherited from our own process, it would turn a spawned Electron app into Node.
    'ELECTRON_RUN_AS_NODE',
    'ELECTRON_OVERRIDE_DIST_PATH',
    // TryMyDev's dev server: an electron-vite application would load our page instead of its own.
    'ELECTRON_RENDERER_URL',
    // cmd.exe stops running a .bat from the current folder: node-pty's build calls
    // `cd shared && GetCommitHash.bat` and fails. The approved code runs anyway; nothing gained.
    'NoDefaultCurrentDirectoryInExePath',
    // Rebuilt below; Windows spells it both ways.
    'PATH'
  ].map((name) => name.toUpperCase())
)

/**
 * The tester's environment, minus what looks like a credential — a GitHub or cloud token
 * has no business reaching a branch built from someone else's code — and minus their own
 * tool settings. TRYMYDEV_PASS_ENV names, comma-separated, the ones an application does need.
 */
function inheritedEnv(): NodeJS.ProcessEnv {
  const passed = new Set(
    (process.env.TRYMYDEV_PASS_ENV ?? '')
      .split(',')
      .map((name) => name.trim().toUpperCase())
      .filter(Boolean)
  )
  return Object.fromEntries(
    Object.entries(process.env).filter(([name, value]) => {
      const upper = name.toUpperCase()
      if (passed.has(upper)) return true
      if (MACHINE_SETTINGS.has(upper) || AGENTS.has(upper) || CREDENTIAL.test(name)) return false
      return PROXY.test(name) || !URL_WITH_PASSWORD.test(value ?? '')
    })
  )
}

const inherits = (name: string): boolean => Object.keys(process.env).some((key) => key.toUpperCase() === name)

/**
 * npm, pip, uv and Electron's downloader read HTTPS_PROXY, never the proxy configured in
 * the system or its PAC file. Given the one the system uses, unless the tester set their own.
 */
function proxyEnv(proxy: string | undefined): Record<string, string> {
  if (!proxy || ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY'].some(inherits)) return {}
  return {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    // An application talking to its own server on this computer must not go through it.
    ...(inherits('NO_PROXY') ? {} : { NO_PROXY: 'localhost,127.0.0.1,::1' }),
    ELECTRON_GET_USE_PROXY: '1',
    GLOBAL_AGENT_HTTPS_PROXY: proxy
  }
}

/** Where the JDK, the Android SDK, Gradle and Flutter find what TryMyDev prepared. */
function mobileEnv(toolchain: Toolchain): Record<string, string> {
  const env: Record<string, string> = {}
  if (toolchain.java) env.JAVA_HOME = toolchain.java.home
  if (toolchain.java || toolchain.androidSdk || toolchain.flutter) {
    env.GRADLE_USER_HOME = cacheDir('gradle')
    env.PUB_CACHE = cacheDir('pub')
  }
  if (toolchain.androidSdk) {
    env.ANDROID_HOME = toolchain.androidSdk
    env.ANDROID_SDK_ROOT = toolchain.androidSdk
    env.ANDROID_USER_HOME = androidUserDir()
    env.ANDROID_AVD_HOME = androidAvdDir()
  }
  if (toolchain.flutter) {
    env.FLUTTER_ROOT = toolchain.flutter.root
    // Flutter asks once whether it may send usage data; nothing here can answer.
    env.FLUTTER_SUPPRESS_ANALYTICS = 'true'
    env.DART_SUPPRESS_ANALYTICS = 'true'
  }
  return env
}

/**
 * pnpm and yarn, through Corepack: their downloads in the store like npm's, never a prompt
 * nobody can answer, and the checkout left as it is — Corepack would pin its version in package.json.
 */
function packageManagerEnv(): NodeJS.ProcessEnv {
  return {
    COREPACK_HOME: cacheDir('corepack'),
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    COREPACK_ENABLE_AUTO_PIN: '0',
    // A pnpm project whose script calls yarn, or the reverse, is run rather than refused.
    COREPACK_ENABLE_STRICT: '0',
    // pnpm 9 reads npm_config_*, pnpm 10 pnpm_config_*.
    npm_config_store_dir: cacheDir('pnpm'),
    pnpm_config_store_dir: cacheDir('pnpm'),
    // Scripts written for a POSIX shell — `turbo --filter='./apps/x'`, `VAR="" next dev` — run as their
    // developers meant on Windows too, as yarn 2+ always does, instead of through cmd.exe (tldraw, karakeep).
    ...(process.platform === 'win32' ? { npm_config_shell_emulator: 'true', pnpm_config_shell_emulator: 'true' } : {}),
    YARN_CACHE_FOLDER: cacheDir('yarn'),
    YARN_GLOBAL_FOLDER: cacheDir('yarn'),
    YARN_ENABLE_TELEMETRY: '0',
    // Turborepo 2 hands a task only the variables turbo.json lists ("strict", its default): everything set
    // here — the shell emulator, the stores, msvs_version — was gone in every package of a turbo monorepo
    // (karakeep's `'""' is not recognized`, measured with turbo 2.10). Loose passes the environment as given.
    TURBO_ENV_MODE: 'loose',
    TURBO_TELEMETRY_DISABLED: '1',
    // Nx starts a daemon that outlives the application: stopping a branch left its node.exe holding memory and
    // the checkout's files (seen after jsoncrack/shadcn, 2026-12-02).
    NX_DAEMON: 'false',
    NX_NO_CLOUD: 'true',
    // Nx 24 shares one task cache per workspace in ~/.nx, keyed on nx.json's `nxCloudId` — which a fork
    // copies: its build outputs would be replayed into the official branch. Relative, it resolves against
    // the workspace root: each checkout keeps its own, removed with it.
    NX_CACHE_DIRECTORY: '.nx/cache'
  }
}

export function buildEnv(ctx: RunContext): NodeJS.ProcessEnv {
  const { node } = ctx.toolchain
  const python = ctx.toolchain.venvPython ?? ctx.toolchain.python?.bin
  const env: NodeJS.ProcessEnv = {
    ...inheritedEnv(),
    ...proxyEnv(ctx.toolchain.proxy),
    ...mobileEnv(ctx.toolchain),
    // Downloads stay in the store: measured and cleaned up by Storage, and on the
    // volume of the environments uv hardlinks them into.
    UV_CACHE_DIR: cacheDir('uv'),
    PIP_CACHE_DIR: cacheDir('pip'),
    npm_config_cache: cacheDir('npm'),
    electron_config_cache: cacheDir('electron'),
    ...packageManagerEnv(),
    UV_PYTHON_INSTALL_DIR: pythonsDir(),
    UV_PYTHON_PREFERENCE: 'only-managed',
    // Windows in a non-UTF-8 locale: without it, a script printing an emoji into a log crashes.
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    // Output reaches the log — and the address of a server reaches TryMyDev — as it is printed.
    PYTHONUNBUFFERED: '1',
    // Packages the tester installed with `pip install --user` stay out of the environments.
    PYTHONNOUSERSITE: '1',
    // Certificates of the system on top of Node's own: a company's inspecting proxy is trusted.
    NODE_USE_SYSTEM_CA: '1',
    // The application shows in TryMyDev's window: a dev server opening the tester's browser too (Vite,
    // Create React App) put a second copy on whatever screen they were working on.
    BROWSER: 'none',
    // `mkcert -install` asked the tester to trust a root authority a branch's code made (gittok): no trust store,
    // and an authority of TryMyDev's own, never the tester's mkcert key.
    TRUST_STORES: 'none',
    CAROOT: cacheDir('mkcert'),
    ...ctx.toolchain.env,
    ...ctx.extraEnv,
    // Read by the Windows shims: a batch file holding a path with accents breaks, a variable does not.
    ...(node ? { TRYMYDEV_NODE: node.bin, TRYMYDEV_NPM_CLI: npmCliPath(node.bin), TRYMYDEV_NPX_CLI: npxCliPath(node.bin) } : {}),
    ...(node && corepackDir(node.bin) ? { TRYMYDEV_COREPACK: corepackDir(node.bin) } : {}),
    ...(python ? { TRYMYDEV_PYTHON: python } : {}),
    ...(ctx.toolchain.gypPython ? { npm_config_python: ctx.toolchain.gypPython } : {}),
    PATH: buildPath(ctx.toolchain),
    NO_UPDATE_NOTIFIER: '1',
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false'
  }
  const hook = node ? join(shimDir(node.id), NODE_HOOK_FILE) : undefined
  if (hook && existsSync(hook)) env.NODE_OPTIONS = withRequire(env.NODE_OPTIONS, hook)
  return env
}

/**
 * `open` and `opn` ignore `BROWSER`: the hook beside the shims stops them (runtimes/no-browser.ts), added to
 * whatever NODE_OPTIONS the project already asks for.
 */
export function withRequire(options: string | undefined, file: string): string {
  // Inside quotes NODE_OPTIONS reads a backslash as an escape: `C:\Users` became `C:Users`.
  return [options?.trim(), `--require "${file.replace(/\\/g, '/')}"`].filter(Boolean).join(' ')
}

/**
 * Maps the tool names a manifest may use onto the runtimes we provide, so
 * `npm install` or `pip install -r requirements.txt` means the same thing on
 * every machine — and never depends on what the tester happens to have.
 */
function resolveCommand(
  command: string,
  args: string[],
  toolchain: Toolchain,
  cwd?: string
): { file: string; args: string[] } {
  const { node, python, venvPython, uvBin, flutter } = toolchain
  const name = basename(command).toLowerCase().replace(/\.(exe|cmd|bat)$/, '')

  // The project's own Gradle wrapper, written `gradlew` or `./gradlew` on every system.
  if (name === 'gradlew' && cwd && /^(\.[\\/])?gradlew(\.bat)?$/i.test(command)) {
    return { file: join(cwd, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew'), args }
  }
  if ((name === 'flutter' || name === 'dart') && flutter) {
    return { file: join(flutter.root, 'bin', process.platform === 'win32' ? `${name}.bat` : name), args }
  }

  if (name === 'node' && node) return { file: node.bin, args }
  if (name === 'npm' && node) return { file: node.bin, args: [npmCliPath(node.bin), ...args] }
  if (name === 'npx' && node) return { file: node.bin, args: [npxCliPath(node.bin), ...args] }
  if (((COREPACK_TOOLS as readonly string[]).includes(name) || name === 'corepack') && node) {
    const corepack = corepackDir(node.bin)
    if (!corepack) {
      throw new Error(`Corepack, which provides ${name}, is missing from Node.js ${node.id.split('-')[1]} and from TryMyDev.`)
    }
    return { file: node.bin, args: [join(corepack, `${name}.js`), ...args] }
  }
  if (name === 'uv' && uvBin) return { file: uvBin, args }

  if (name === 'python' || name === 'python3') {
    const bin = venvPython ?? python?.bin
    if (bin) return { file: bin, args }
  }
  if (name === 'pip' || name === 'pip3') {
    // uv resolves and installs far faster, and shares wheels between environments.
    if (uvBin && venvPython) return { file: uvBin, args: uvPipArgs(args, venvPython) }
    const bin = venvPython ?? python?.bin
    if (bin) return { file: bin, args: ['-m', 'pip', ...args] }
  }

  return { file: resolveOnPath(command, toolchain), args }
}

/**
 * `pip` run through uv, with pip's meaning: pip takes the best version across every index, uv stops at
 * the first index that has the package — `setuptools==69.5.1` was looked up on the PyTorch index alone.
 */
export function uvPipArgs(args: string[], venvPython: string): string[] {
  const extra = args.some((a) => a === '--extra-index-url' || a.startsWith('--extra-index-url='))
  const chosen = args.some((a) => a === '--index-strategy' || a.startsWith('--index-strategy='))
  return ['pip', ...args, ...(extra && !chosen ? ['--index-strategy', 'unsafe-best-match'] : []), '--python', venvPython]
}

function resolveOnPath(command: string, toolchain: Toolchain): string {
  if (command.includes(sep) || command.includes('/')) return command
  // Without a shell nothing looks up `pnpm.cmd` for us: the system PATH is searched too.
  const dirs = [...toolchain.pathDirs, ...(process.env.PATH ?? '').split(delimiter).filter(Boolean)]
  const extensions =
    process.platform === 'win32' && extname(command) === '' ? ['.exe', '.cmd', '.bat'] : ['']
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = join(dir, command + ext)
      if (existsSync(candidate)) return candidate
    }
  }
  return command
}

/** Runs a command to completion, streaming its output into the branch log. */
export function run(line: string, ctx: RunContext): Promise<void> {
  const [command, ...rest] = splitCommand(line)
  if (!command) return Promise.resolve()
  const { file, args } = resolveCommand(command, rest, ctx.toolchain, ctx.cwd)

  return new Promise((resolve, reject) => {
    ctx.log.line(`$ ${line}`)
    const child = start(file, args, ctx)
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) return resolve()
      reject(new Error(`Command failed (exit code ${code}): ${line}\n${ctx.log.getTail(15)}`))
    })
  })
}

/**
 * Starts a command and hands the process back, for servers and applications. Given
 * `output`, a file descriptor, it is detached and writes there instead of a pipe.
 */
export function startProcess(line: string, ctx: RunContext, output?: number): ChildProcess {
  const [command, ...rest] = splitCommand(line)
  const { file, args } = resolveCommand(command ?? '', rest, ctx.toolchain, ctx.cwd)
  ctx.log.line(`$ ${line}`)
  return start(file, args, ctx, output)
}

/**
 * A tool TryMyDev runs itself — adb, sdkmanager — with its arguments as a list: what an agent
 * types never goes through command splitting. Logged unless `logged` is false.
 */
export function spawnTool(file: string, args: string[], ctx: RunContext, logged = true): ChildProcess {
  return start(file, args, ctx, undefined, logged)
}

/**
 * Every process TryMyDev waits on — install and build steps, servers, tools — but not the applications
 * handed a log file to outlive it. On POSIX they have a process group of their own and would go on
 * writing into the checkout and the stores once TryMyDev has quit; Windows ends them with its job
 * object. Module-level because it is the process's own: quitting ends them all, whichever job started them.
 */
const steps = new Set<ChildProcess>()

/** At quit: what TryMyDev was waiting on goes with it, as it does on Windows. */
export function killSteps(): void {
  for (const child of steps) killTree(child)
}

function start(file: string, args: string[], ctx: RunContext, output?: number, logged = true): ChildProcess {
  // cross-spawn runs .cmd and .bat files through cmd.exe with every argument escaped;
  // handing them to cmd.exe as they are would let an argument such as "a&whoami" run whoami.
  const child = crossSpawn(file, args, {
    cwd: ctx.cwd,
    env: buildEnv(ctx),
    windowsHide: true,
    // POSIX: a process group of its own, so killTree reaches its children. Windows:
    // only what must outlive TryMyDev leaves the job object that ends with it.
    detached: process.platform !== 'win32' || output !== undefined,
    stdio: output === undefined ? [ctx.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] : ['ignore', output, output]
  })
  // A program that could not start has no PID, and never closes.
  if (output === undefined && child.pid !== undefined) {
    steps.add(child)
    child.once('close', () => steps.delete(child))
  }
  if (ctx.input !== undefined && child.stdin) {
    child.stdin.on('error', () => undefined)
    child.stdin.end(ctx.input)
  }

  if (logged) {
    child.stdout?.on('data', (d: Buffer) => ctx.log.write(d.toString()))
    child.stderr?.on('data', (d: Buffer) => ctx.log.write(d.toString()))
  }
  const { signal } = ctx
  // An abort event fires once: a job cancelled before this command began would never stop it.
  if (signal?.aborted) killTree(child)
  else if (signal) {
    const abort = (): void => killTree(child)
    signal.addEventListener('abort', abort, { once: true })
    child.once('close', () => signal.removeEventListener('abort', abort))
  }
  return child
}

/**
 * Waits for a call that takes no signal, and stops waiting the moment the job is cancelled: what the
 * call was doing — a request to GitHub — finishes unheard.
 */
export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      work.catch(() => undefined)
      return reject(signal.reason)
    }
    const abort = (): void => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/**
 * Stops a process and everything it started. Killing only the direct child leaves
 * the server behind `npm run dev` running, and holding its port. Takes a PID for an
 * application found again after a restart.
 */
export function killTree(target: ChildProcess | number): void {
  const pid = typeof target === 'number' ? target : target.pid
  if (pid === undefined) return
  if (typeof target !== 'number' && (target.exitCode !== null || target.signalCode !== null)) return
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
    spawn(taskkill, ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on(
      'error',
      () => signal(pid)
    )
    return
  }
  if (!signal(-pid)) signal(pid)
}

function signal(pid: number): boolean {
  try {
    process.kill(pid, 'SIGTERM')
    return true
  } catch {
    return false
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Executable name of a running process — what tells an application from a reused PID. */
export async function processImage(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === 'win32') {
      const tasklist = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tasklist.exe')
      const { stdout } = await execFileAsync(tasklist, ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        windowsHide: true
      })
      const row = stdout.match(/^"([^"]+)","(\d+)"/m)
      return row && Number(row[2]) === pid ? row[1].toLowerCase() : undefined
    }
    if (process.platform === 'linux') {
      // `ps -o comm` gives the name of the main thread, which Node renames "MainThread": the
      // executable itself is the link /proc keeps.
      const exe = await readlink(`/proc/${Math.trunc(pid)}/exe`)
      return basename(exe.replace(/ \(deleted\)$/, '')).toLowerCase() || undefined
    }
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'comm='])
    return basename(stdout.trim()).toLowerCase() || undefined
  } catch {
    return undefined
  }
}

/**
 * When a process started, in milliseconds. A PID and an executable name are not enough
 * to recognise an application after a restart: `node.exe` or `python.exe` holding the
 * same PID may well be one of the tester's own.
 */
export async function processStartTime(pid: number): Promise<number | undefined> {
  try {
    if (process.platform === 'win32') {
      const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const { stdout } = await execFileAsync(
        powershell,
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Math.trunc(pid)}).StartTime.ToUniversalTime().ToString('o')`],
        { windowsHide: true, timeout: 20_000 }
      )
      const time = Date.parse(stdout.trim())
      return Number.isNaN(time) ? undefined : time
    }
    if (process.platform === 'linux') {
      // `ps -o lstart` rounds the start and the boot time to the second: up to 2 s early, enough to take an
      // application's own relaunch for an older process. /proc counts in hundredths of a second since boot.
      const [line, uptime] = await Promise.all([readFile(`/proc/${Math.trunc(pid)}/stat`, 'utf-8'), readFile('/proc/uptime', 'utf-8')])
      // The name, in parentheses, may hold spaces; the start is the 22nd field, the 20th after it.
      const started = Number(line.slice(line.lastIndexOf(')') + 2).split(' ')[19]) / 100
      const time = Date.now() - (parseFloat(uptime) - started) * 1000
      return Number.isNaN(time) ? undefined : time
    }
    const { stdout } = await execFileAsync('ps', ['-p', String(Math.trunc(pid)), '-o', 'lstart='], {
      env: { ...process.env, LC_ALL: 'C' }
    })
    const time = Date.parse(stdout.trim())
    return Number.isNaN(time) ? undefined : time
  } catch {
    return undefined
  }
}

/**
 * Captures stdout instead of only logging it — used to ask a project a question.
 * `quiet` keeps the answer out of the branch log, for questions whose failure is expected.
 */
export function capture(line: string, ctx: RunContext, options: { quiet?: boolean } = {}): Promise<string> {
  const [command, ...rest] = splitCommand(line)
  const { file, args } = resolveCommand(command ?? '', rest, ctx.toolchain, ctx.cwd)

  return new Promise((resolve, reject) => {
    const child = start(file, args, ctx, undefined, !options.quiet)
    let out = ''
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()))
    child.on('error', reject)
    child.on('close', (code) =>
      code === 0 ? resolve(out) : reject(new Error(`Command failed (exit code ${code}): ${line}`))
    )
  })
}
