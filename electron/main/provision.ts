import { randomBytes } from 'crypto'
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { lstat, mkdir, readdir, readFile, realpath, stat, unlink, writeFile } from 'fs/promises'
import { delimiter, dirname, isAbsolute, join, relative } from 'path'
import * as tar from 'tar'
import {
  dedupeTree,
  hardlinkTree,
  hashString,
  linkDir,
  readJson,
  removePath,
  removeTree,
  renameRetrying,
  sha256File,
  writeJson
} from './fsx'
import { withLock } from './lock'
import { findApk } from './android'
import { downloadArtifact, findArtifact, SUBMODULES_MAX, submoduleCommits } from './github'
import { installDigest, reviewInstall } from './install-changes'
import { approvalOf, commandsOf, isForeign, manifestHash, resolveManifest, startDir, startFor, startLines, stepsFor, wants, waysOf } from './manifest'
import { scanDependencies } from './dependency-scan'
import { scanInstallCode } from './install-scan'
import { systemProxy } from './network'
import {
  appShared,
  branchDir,
  cacheDir,
  checkoutDir,
  dedupedMarker,
  filesStore,
  nestedList,
  nodeCacheDir,
  nodeModulesStore,
  rootDir,
  shortDir,
  shortOwnerPath,
  statePath,
  tmpDir,
  venvStore
} from './paths'
import { git, type LocalHead } from './local-git'
import { fetchArchive, headOf, peekHead, type Known } from './sources'
import { ensureFreeSpace } from './storage'
import { abortable, run, type Toolchain } from './proc'
import * as registry from './registry'
import { expectedElectronMajor, needsOwnElectron, resolveElectronBinary } from './runner'
import { cachedNode, ensureNode } from './runtimes/node'
import { cachedUv, ensurePython, ensureUv } from './runtimes/python'
import { ensureNoBrowser } from './runtimes/no-browser'
import { cachedAndroidSdk, ensureAndroidSdk, platformOf } from './runtimes/android'
import { extract } from './runtimes/download'
import { cachedFlutter, ensureFlutter } from './runtimes/flutter'
import { cachedRust, msvsVersion } from './runtimes/compilers'
import { cachedGit, ensureGit } from './runtimes/git'
import { cachedJava, ensureJava } from './runtimes/java'
import { githubToken } from './settings'
import { ensurePythonShims, ensureShims } from './runtimes/shim'
import { INSIDE, readPackage, readText } from './detect/files'
import { gypPython } from './detect/node-version'
import { causeOf, type BranchLog } from './logger'
import { PRODUCT } from './types'
import type { App, Approval, Branch, BranchState, GithubSource, JobStep, Manifest, StartSpec, Step } from './types'

export type Emit = (step: JobStep, message: string, percent?: number) => void

/** Raised when a manifest has never been shown to the user, or has changed. */
export class ApprovalRequired extends Error {
  readonly approval: Approval

  constructor(approval: Approval) {
    super(`${approval.appName} needs your approval before it runs.`)
    this.approval = approval
  }
}

/** What one start has tried: a build is not run twice, nor the same start launched twice. */
export interface Attempts {
  built: Set<string>
  failed: Set<string>
  launched: Set<string>
  /** The first failure, and the step it happened at: what the tester is told when no way is left. */
  failure?: { error: unknown; step: JobStep }
  /** Each way that failed this start, in order: what an agent reads to tell them apart. */
  tried: { way: number; step: JobStep; error: string; cause?: string }[]
}

export interface Provisioned {
  checkout: string
  /** The whole manifest, fallbacks included; `wayOf(manifest, way)` is what starts. */
  manifest: Manifest
  /** The way built and about to start: 0 the manifest's own build and start, then its fallbacks. */
  way: number
  attempts: Attempts
  state: BranchState
  toolchain: Toolchain
}

const buildKey = (steps: Step[]): string => JSON.stringify(steps)
const startKey = (start: StartSpec): string => JSON.stringify(start)

function attempted(manifest?: Manifest, way?: number): Attempts {
  const attempts: Attempts = { built: new Set(), failed: new Set(), launched: new Set(), tried: [] }
  const done = manifest && way !== undefined ? waysOf(manifest)[way] : undefined
  if (done) {
    attempts.built.add(buildKey(stepsFor(done.build)))
    attempts.launched.add(startKey(done.start))
  }
  return attempts
}

export function readState(appId: string, key: string): BranchState {
  return readJson<BranchState>(statePath(appId, key), {})
}

export function patchState(appId: string, key: string, patch: Partial<BranchState>): BranchState {
  const state = { ...readState(appId, key), ...patch }
  writeJson(statePath(appId, key), state)
  return state
}

/**
 * Head commit, or null when it cannot be read. On GitHub, conditional: free with a token only;
 * a local clone is free.
 */
export async function checkRemote(branch: Branch): Promise<string | null> {
  try {
    const sha = await peekHead(branch, known(readState(branch.appId, branch.key)))
    patchState(branch.appId, branch.key, { lastCheck: new Date().toISOString() })
    return sha
  } catch {
    return null
  }
}

/** The sources last read, and what the local folder looked like then. */
function known(state: BranchState): Known | undefined {
  return state.sha ? { sha: state.sha, fingerprint: state.fingerprint } : undefined
}

export async function provision(
  app: App,
  branch: Branch,
  log: BranchLog,
  emit: Emit,
  signal: AbortSignal
): Promise<Provisioned> {
  const checkout = checkoutDir(app.id, branch.key)
  const state = readState(app.id, branch.key)

  emit('resolve', branch.kind === 'local' ? 'Reading the local folder…' : 'Reading the latest commit from GitHub…')
  let head: LocalHead
  try {
    head = await abortable(headOf(branch, (line) => log.line(line), known(state)), signal)
  } catch (err) {
    // GitHub out of reach is no reason not to start; a local folder's refusal — too many
    // untracked files — is, and must be read.
    if (signal.aborted || !state.builtSha || branch.kind === 'local') throw err
    log.line(`[resolve] ${(err as Error).message} — starting the cached build`)
    head = { sha: state.builtSha }
  }
  const sha = head.sha
  for (const warning of head.warnings ?? []) log.line(`[resolve] warning: ${warning}`)
  // The same sources, a folder touched without changing them: its new look stands for them too.
  if (head.fingerprint && head.fingerprint !== state.fingerprint && sha === state.sha) {
    patchState(app.id, branch.key, { fingerprint: head.fingerprint })
  }

  // ── Fast path: nothing moved, nothing to do ────────────────────────────────
  if (state.builtSha === sha && existsSync(checkout)) {
    const manifest = resolveManifest(checkout, app, branch)
    // An APK GitHub Actions built needs nothing of what would have built it.
    const prebuilt = state.apk !== undefined && existsSync(join(branchDir(app.id, branch.key), state.apk))
    const toolchain = prebuilt ? await bareToolchain(manifest) : await cachedToolchain(manifest, state)
    // A checkout that lost its dependencies — an antivirus, a temporary-files cleaner, a hand —
    // is prepared again rather than started broken.
    const intact = prebuilt || !state.nodeKey || existsSync(join(checkout, 'node_modules'))
    if (!intact) log.line('[cache] node_modules is gone from the checkout — preparing it again')
    if (toolchain && intact && manifestHash(manifest) === state.manifestHash) {
      signal.throwIfAborted()
      log.line(`[cache] ${sha.slice(0, 7)} already built — nothing to do`)
      // A few stats: a branch prepared before its Electron was fetched at install gets it now.
      if (!prebuilt && toolchain.node) await fetchElectronBinaries(checkout, toolchain, log, signal)
      // An example name learnt since the build (`.env.default`) reaches checkouts built before.
      await envFromExample(checkout, log)
      toolchain.env = { ...(await localSecrets(checkout)), ...toolchain.env }
      emit('done', `Already up to date (${sha.slice(0, 7)}) — starting now`)
      const way = Math.min(state.way ?? 0, waysOf(manifest).length - 1)
      return { checkout, manifest, way, attempts: attempted(manifest, way), state, toolchain }
    }
  }

  // Sources already extracted for this commit — waiting for an approval, or after a
  // failed build — are used as they are.
  if (state.sha !== sha || !existsSync(checkout)) {
    await fetchSources(app, branch, sha, log, emit, signal)
  }
  patchState(app.id, branch.key, { sha, fingerprint: head.fingerprint, builtSha: undefined })

  emit('manifest', 'Reading the project manifest…')
  const manifest = resolveManifest(checkout, app, branch)
  const hash = manifestHash(manifest)
  log.line(`[manifest] ${manifest.name} (${manifest.source})`)

  // Someone else's code is approved with its install files: a commit changing them asks again.
  const install = isForeign(app, branch) ? await installDigest(checkout, commandsOf(manifest), startLines(manifest)) : undefined
  if (!registry.isApproved(app, hash, branch, install)) {
    const approval = approvalOf(app, manifest, branch, archiveGaps(checkout), registry.approvedCommands(app, branch))
    if (install) {
      approval.installDigest = install
      approval.installChanged = registry.installChanged(app, hash, branch, install)
    }
    // Someone else's fork: what it changes in what `npm install` and the like really run.
    if (approval.foreign && app.repo) {
      emit('manifest', `Comparing what runs at install with ${app.repo}…`)
      approval.install = await reviewInstall(checkout, app.repo, approval.commands, startLines(manifest))
      log.line(
        approval.install.unavailable
          ? `[approval] install files not compared: ${approval.install.unavailable}`
          : `[approval] install files changed against ${app.repo}: ${approval.install.changes.map((c) => c.file).join(', ') || 'none'}`
      )
    }
    // Whoever wrote it: a maintainer's stolen account publishes malware under the official name too.
    emit('manifest', 'Checking its dependencies against known malicious packages…')
    approval.dependencies = await scanDependencies(checkout, log, signal, await systemProxy())
    approval.suspicious = await scanInstallCode(checkout, approval.commands, log)
    throw new ApprovalRequired(approval)
  }

  signal.throwIfAborted()
  const start = startFor(manifest)
  if (start.mode === 'android' && start.artifact && branch.kind === 'github') {
    // An artifact that cannot be fetched, or holds no APK, is no reason not to build here.
    const apk = await fetchPrebuilt(app, branch, start.artifact, sha, log, emit, signal).catch((err: Error) => {
      if (signal.aborted) throw err
      log.line(`[prebuilt] ${err.message.split('\n')[0]} — building the APK here`)
      return undefined
    })
    if (apk) {
      const built = patchState(app.id, branch.key, { sha, builtSha: sha, manifestHash: hash, apk, lastCheck: new Date().toISOString() })
      emit('done', `Ready (${sha.slice(0, 7)}, built by GitHub Actions)`)
      return { checkout, manifest, way: 0, attempts: attempted(manifest, 0), state: built, toolchain: await bareToolchain(manifest) }
    }
  }

  emit('runtime', 'Preparing the runtimes…')
  const toolchain = await buildToolchain(manifest, log, checkout)
  signal.throwIfAborted()
  // Before the shared directories are linked in: git would walk into them.
  const submodules = branch.kind === 'github' && !existsSync(join(checkout, '.git')) ? submodulePaths(checkout) : []
  const gitlinks = submodules.length && branch.kind === 'github' ? await submoduleCommits(branch, sha, submodules) : {}
  await commitSources(checkout, sha, toolchain, log, gitlinks)
  await envFromExample(checkout, log)
  toolchain.env = { ...(await localSecrets(checkout)), ...toolchain.env }

  await linkShares(app.id, checkout, manifest)

  // An environment depends on the files that pin it, on the runtime it was built
  // with — native modules target one ABI — and on the commands that installed it.
  const installed = JSON.stringify(manifest.install ?? [])
  const installSteps = stepsFor(manifest.install)
  // pnpm and yarn link their tree with absolute paths: it stays in the checkout, deduplicated
  // by their own store, and is never moved into the shared one. Nor is a tree an install step
  // run in a subfolder spreads over node_modules folders the store does not keep.
  const ownTree =
    installSteps.some((step) => /^(pnpm|yarn)(\s|$)/.test(step.run.trim())) ||
    installSteps.some((step) => step.cwd !== undefined && !/^\.?[\/]?$/.test(step.cwd.trim()))
  const nodeKey = toolchain.node && !ownTree
    ? await keyOf(checkout, manifest.cacheKeys?.node ?? ['package-lock.json'], [toolchain.node.id, installed, ...(await nodeInputs(checkout))])
    : undefined
  const pythonFiles = manifest.cacheKeys?.python ?? ['requirements.txt']
  // An environment holding the checkout itself — `pip install -e .` — points at this branch's folder.
  const pythonSalt = toolchain.python
    ? [toolchain.python.id, installed, ...(branchBoundPython(checkout, pythonFiles, installSteps) ? [`branch:${branch.key}`] : [])]
    : undefined
  const pythonKey = pythonSalt ? await pythonKeyOf(checkout, pythonFiles, pythonSalt, installSteps) : undefined
  // Recorded before the stores are touched, so a prune running meanwhile keeps them.
  patchState(app.id, branch.key, { nodeKey, pythonKey })
  // A tree no key stands for — pnpm's and yarn's, a project without a lockfile or requirements —
  // lives in the checkout alone: a new commit starts without it, whatever the other is cached.
  const keyed = (!toolchain.node || nodeKey !== undefined) && (!toolchain.python || pythonKey !== undefined)
  const prepared = (): boolean => keyed && isInstalled(nodeKey, pythonKey)
  // An install stopped by a full disk leaves half a tree behind: better not to begin one.
  if (!prepared()) await ensureFreeSpace(rootDir())

  const nodeModules = join(checkout, 'node_modules')
  /** The checkout's node_modules is the store's own tree: copied from it, or copied into it. */
  let storeTree = false
  let cached = false
  // Two branches on the same environments install them once: the second waits, then copies.
  await withLocks([pythonKey && `venv:${pythonKey}`, nodeKey && `node-deps:${nodeKey}`], async () => {
    signal.throwIfAborted()
    if (pythonKey) toolchain.venvPython = await ensureVenv(pythonKey, toolchain, log, emit, signal)
    if (prepared()) {
      if (nodeKey) await copyNodeModules(nodeKey, checkout)
      storeTree = nodeKey !== undefined
      cached = true
      log.line('[install] environments already prepared — reusing them')
      emit('install', 'Dependencies already cached')
      return
    }
    // npm would replace a link with a real directory anyway: it installs beside the
    // shared store, never through it, and the result is adopted afterwards.
    if (nodeKey || (await lstat(nodeModules).catch(() => undefined))?.isSymbolicLink()) await removePath(nodeModules)
    await runSteps('install', installSteps, checkout, toolchain, log, emit, signal)
    if (nodeKey) storeTree = await adoptNodeModules(checkout, nodeKey, await nestedTrees(checkout), log)
    else if (toolchain.node) await dedupeOwnTree(nodeModules, log)
    if (pythonKey) await writeFile(markerPath('venv', pythonKey), pythonKey, 'utf-8')
  })
  // What the project's own install scripts write into the checkout, the store's tree does not bring.
  if (cached && nodeKey) await rootScripts(checkout, installSteps, toolchain, log, emit, signal)
  if (toolchain.node) await fetchElectronBinaries(checkout, toolchain, log, signal)

  let electronBinary: string | undefined
  let electronMajor: string | undefined
  const electronWay = waysOf(manifest).find((way) => way.start.mode === 'electron')
  if (electronWay) {
    const root = startDir(checkout, electronWay.start)
    electronMajor = expectedElectronMajor(root)
    if (needsOwnElectron(electronMajor)) {
      emit('runtime', 'Fetching the Electron runtime of the branch…')
      try {
        electronBinary = await resolveElectronBinary({ toolchain, cwd: root, log, signal })
      } catch (err) {
        // The install produced a tree without a usable Electron; invalidate it or every retry
        // skips the install and fails at the very same point. Only when it is the store's tree:
        // a copy kept beside a store another branch completed says nothing of that store.
        if (nodeKey && storeTree) {
          await withLock(`node-deps:${nodeKey}`, () => removePath(markerPath('node', nodeKey)))
        }
        throw err
      }
    }
  }

  const ways = { checkout, manifest, toolchain, attempts: attempted() }
  const way = await nextWay(ways, 0, log, emit, signal)
  if (way === undefined) throw ways.attempts.failure?.error
  // Said at the build, where it failed, rather than at the start.
  if (start.mode === 'android') log.line(`[build] APK: ${relative(checkout, findApk(checkout, start.apk))}`)

  const built = patchState(app.id, branch.key, {
    sha,
    builtSha: sha,
    manifestHash: hash,
    electronMajor,
    electronBinary,
    apk: undefined,
    lastCheck: new Date().toISOString()
  })
  emit('done', `Ready (${sha.slice(0, 7)})`)
  return { ...ways, way, state: built }
}

/**
 * The first way from `from` on that builds, its start not launched yet with what it builds; undefined when
 * none is left. A build that failed is not run again, one that passed is not run twice: a fallback that only
 * starts differently costs no second build, and one that starts without the build runs only after it failed.
 */
export async function nextWay(
  p: Pick<Provisioned, 'checkout' | 'manifest' | 'toolchain' | 'attempts'>,
  from: number,
  log: BranchLog,
  emit: Emit,
  signal: AbortSignal
): Promise<number | undefined> {
  const ways = waysOf(p.manifest)
  for (let i = from; i < ways.length; i++) {
    const steps = stepsFor(ways[i].build)
    const build = buildKey(steps)
    const start = startKey(ways[i].start)
    if (p.attempts.failed.has(build)) continue
    if (p.attempts.launched.has(start) && (steps.length === 0 || p.attempts.built.has(build))) continue
    if (steps.length > 0 && !p.attempts.built.has(build)) {
      const mark = log.lineCount
      try {
        await runSteps('build', steps, p.checkout, p.toolchain, log, emit, signal)
        p.attempts.built.add(build)
      } catch (err) {
        if (signal.aborted) throw err
        p.attempts.failed.add(build)
        p.attempts.failure ??= { error: err, step: 'build' }
        p.attempts.tried.push({ way: i, step: 'build', error: (err as Error).message, cause: causeOf(log.linesSince(mark)) })
        log.line(`[build] failed: ${(err as Error).message}`)
        continue
      }
    }
    if (i > 0) log.line(`[way] trying another way to start: ${describeWay(ways[i], steps)}`)
    p.attempts.launched.add(start)
    return i
  }
  return undefined
}

function describeWay(way: { start: StartSpec }, steps: Step[]): string {
  const start = way.start.mode === 'electron' ? 'the Electron application' : way.start.mode === 'android' ? 'the APK' : way.start.run
  return steps.length > 0 ? `${steps.map((s) => s.run).join(', ')}, then ${start}` : `${start}, without building`
}

// ── Steps ─────────────────────────────────────────────────────────────────────

async function buildToolchain(manifest: Manifest, log: BranchLog, checkout: string): Promise<Toolchain> {
  const proxy = await systemProxy()
  if (proxy) log.line(`[network] system proxy ${proxy}`)
  const toolchain: Toolchain = { pathDirs: [], env: manifest.env, proxy }
  // Installed by the tester from a failure that needed it: offered to every native build.
  const rust = (wants(manifest, 'node') || wants(manifest, 'python')) && cachedRust()
  if (rust) {
    toolchain.pathDirs.push(rust.pathDir)
    toolchain.env = { ...rust.env, ...toolchain.env }
  }

  if (wants(manifest, 'node')) {
    const msvs = await msvsVersion()
    if (msvs) {
      log.line(`[runtime] native modules build with Visual Studio ${msvs}, the installation that has every component`)
      toolchain.env = { npm_config_msvs_version: msvs, ...toolchain.env }
    }
    const node = await ensureNode(manifest.runtime?.node, log)
    toolchain.node = node
    toolchain.pathDirs.push(await ensureShims(node.id, node.bin), node.dir)
    const pkg = readPackage(checkout)
    const gyp = pkg && gypPython(checkout, pkg)
    if (gyp) {
      log.line(`[runtime] native modules build with Python ${gyp}: an old node-gyp (node-sass, or one the lockfile pins) needs distutils, gone from 3.12`)
      toolchain.gypPython = (await ensurePython(gyp, await ensureUv(log), log, proxy)).bin
    }
  }
  if (wants(manifest, 'python')) {
    const uvBin = await ensureUv(log)
    const python = await ensurePython(manifest.runtime?.python, uvBin, log, proxy)
    toolchain.python = python
    toolchain.uvBin = uvBin
    toolchain.pathDirs.push(python.dir, dirname(uvBin), ...(await ensurePythonShims()))
  }
  if (wants(manifest, 'java')) toolchain.java = await ensureJava(manifest.runtime?.java, log)
  if (wants(manifest, 'android')) {
    toolchain.androidSdk = await ensureAndroidSdk(toolchain, log, compilePlatform(checkout))
    await gradleSettings()
  }
  if (wants(manifest, 'flutter')) {
    const git = await ensureGit(log)
    if (git) toolchain.pathDirs.push(git)
    toolchain.flutter = await ensureFlutter(manifest.runtime?.flutter, log)
  }
  addMobile(toolchain)
  return toolchain
}

/**
 * Gradle without a daemon, and Kotlin compiled inside it: a daemon left running would hold the
 * checkout's files, and the next update could not replace them. Written in TryMyDev's Gradle
 * home, whose settings come before a project's.
 */
async function gradleSettings(): Promise<void> {
  await mkdir(cacheDir('gradle'), { recursive: true })
  await writeFile(
    join(cacheDir('gradle'), 'gradle.properties'),
    'org.gradle.daemon=false\nkotlin.compiler.execution.strategy=in-process\n',
    'utf-8'
  )
}

/** The platform the application module compiles against, read from its Gradle build. */
function compilePlatform(checkout: string): string | undefined {
  for (const file of ['app/build.gradle', 'app/build.gradle.kts', 'android/app/build.gradle', 'android/app/build.gradle.kts']) {
    try {
      const platform = platformOf(readFileSync(join(checkout, file), 'utf-8'))
      if (platform) return platform
    } catch {
      /* not this layout */
    }
  }
  return undefined
}

/** The JDK, the Android SDK and Flutter on PATH, as the manifest's commands expect them. */
function addMobile(toolchain: Toolchain): void {
  if (toolchain.java) toolchain.pathDirs.push(join(toolchain.java.home, 'bin'))
  if (toolchain.androidSdk) toolchain.pathDirs.push(join(toolchain.androidSdk, 'platform-tools'))
  if (toolchain.flutter) toolchain.pathDirs.push(join(toolchain.flutter.root, 'bin'))
}

/** What a start that builds nothing needs: the proxy, and the manifest's variables. */
async function bareToolchain(manifest: Manifest): Promise<Toolchain> {
  return { pathDirs: [], env: manifest.env, proxy: await systemProxy() }
}

/** The APK a workflow built from this commit, extracted into the branch folder, relative to it. */
async function fetchPrebuilt(
  app: App,
  branch: Branch & GithubSource,
  name: string,
  sha: string,
  log: BranchLog,
  emit: Emit,
  signal: AbortSignal
): Promise<string | undefined> {
  const repos = [`${branch.owner}/${branch.repo}`, ...(app.repo ? [app.repo] : [])]
  const artifact = await findArtifact(repos, name, sha).catch((err: Error) => {
    log.line(`[prebuilt] ${err.message}`)
    return undefined
  })
  if (!artifact) {
    log.line(
      githubToken()
        ? `[prebuilt] no "${name}" artifact built from ${sha.slice(0, 7)}: building the APK here`
        : '[prebuilt] GitHub serves workflow artifacts with a token only (Settings): building the APK here'
    )
    return undefined
  }
  const base = branchDir(app.id, branch.key)
  const dir = join(base, 'prebuilt')
  const zip = join(tmpDir(), `${branch.key}-${artifact.id}.zip`)
  const progress = (received: number, total: number): void =>
    emit('download', `Downloading the APK built by GitHub Actions… ${(received / 1024 / 1024).toFixed(1)} MB`, total ? Math.round((received / total) * 100) : undefined)
  emit('download', `Downloading the APK built by GitHub Actions (${artifact.repo})…`, 0)
  await mkdir(tmpDir(), { recursive: true })
  try {
    await downloadArtifact(artifact, zip, progress, signal)
    await removeTree(dir)
    await mkdir(dir, { recursive: true })
    await extract(zip, dir, 0)
  } finally {
    await unlink(zip).catch(() => undefined)
  }
  const apk = findApk(dir)
  log.line(`[prebuilt] ${name} from ${artifact.repo}, artifact ${artifact.id}: ${relative(dir, apk)}`)
  return relative(base, apk)
}

/** Same toolchain, but only from what is already on disk — used by the fast path. */
async function cachedToolchain(manifest: Manifest, state: BranchState): Promise<Toolchain | null> {
  const toolchain: Toolchain = { pathDirs: [], env: manifest.env, proxy: await systemProxy() }

  if (wants(manifest, 'node')) {
    const node = cachedNode(manifest.runtime?.node)
    if (!node) return null
    toolchain.node = node
    toolchain.pathDirs.push(await ensureShims(node.id, node.bin), node.dir)
  }
  if (wants(manifest, 'python')) {
    if (!state.pythonKey) return null
    const venvPython = venvInterpreter(venvStore(state.pythonKey))
    // A start command may be `uv run …` or `pip …`: the same uv as when it was built.
    const uvBin = await cachedUv()
    if (!existsSync(venvPython) || !uvBin) return null
    await ensureNoBrowser(venvStore(state.pythonKey))
    toolchain.venvPython = venvPython
    toolchain.uvBin = uvBin
    // The venv's own folder comes first on PATH through buildPath.
    toolchain.pathDirs.push(dirname(uvBin), ...(await ensurePythonShims()))
  }
  if (wants(manifest, 'java')) {
    const java = cachedJava(manifest.runtime?.java)
    if (!java) return null
    toolchain.java = java
  }
  if (wants(manifest, 'android')) {
    toolchain.androidSdk = cachedAndroidSdk()
    if (!toolchain.androidSdk) return null
  }
  if (wants(manifest, 'flutter')) {
    const git = cachedGit()
    const flutter = cachedFlutter(manifest.runtime?.flutter)
    if (git === null || !flutter) return null
    if (git) toolchain.pathDirs.push(git)
    toolchain.flutter = flutter
  }
  addMobile(toolchain)
  return toolchain
}

async function fetchSources(
  app: App,
  branch: Branch,
  sha: string,
  log: BranchLog,
  emit: Emit,
  signal: AbortSignal
): Promise<void> {
  const checkout = checkoutDir(app.id, branch.key)
  // Beside the checkout, on its volume: the rename never crosses drives.
  const staging = `${checkout}.new`
  claimShortDir(app.id)
  const archive = join(tmpDir(), `${branch.key}-${sha.slice(0, 7)}.tar.gz`)

  await mkdir(tmpDir(), { recursive: true })
  await removePath(staging)
  await mkdir(staging, { recursive: true })

  emit('download', branch.kind === 'local' ? 'Reading the sources from the clone…' : 'Downloading the sources…', 0)
  try {
    await fetchArchive(
      branch,
      sha,
      archive,
      (received, total) => {
        const mb = (received / 1024 / 1024).toFixed(1)
        emit('download', `Downloading the sources… ${mb} MB`, total ? Math.round((received / total) * 100) : undefined)
      },
      signal
    )
    signal.throwIfAborted()

    emit('download', 'Extracting…')
    await extractSources(archive, staging, log)
  } finally {
    await unlink(archive).catch(() => undefined)
  }

  // node_modules and the shared directories are links into the stores: they go
  // first, so the delete never reaches the caches behind them.
  await removeTree(checkout)
  await renameRetrying(staging, checkout)
  log.line(`[download] ${sha.slice(0, 7)} extracted`)
  for (const gap of archiveGaps(checkout)) log.line(`[download] warning: ${gap}`)
}

/**
 * A stranger's tarball, before approval: tar keeps every entry inside `dir` (no `..`, no absolute path,
 * no link leading out). An entry that cannot be written — a symbolic link on Windows without developer
 * mode — is skipped: said in the log, it explains what differs between machines.
 */
export function extractSources(archive: string, dir: string, log: BranchLog): Promise<void> {
  return tar.x({
    file: archive,
    cwd: dir,
    strip: 1,
    onwarn: (_code: string, message: string | Error) => log.line(`[download] skipped: ${String(message)}`)
  })
}

/** What an archive of the sources leaves out — said before it turns into a puzzling failure. */
export function archiveGaps(checkout: string): string[] {
  const gaps: string[] = []
  if (existsSync(join(checkout, '.gitmodules'))) {
    gaps.push('The project uses Git submodules, which source archives do not include: their folders arrive empty.')
  }
  let attributes = ''
  try {
    attributes = readFileSync(join(checkout, '.gitattributes'), 'utf-8')
  } catch {
    /* no attributes */
  }
  if (/filter=lfs/.test(attributes)) {
    gaps.push('The project stores files with Git LFS: source archives carry small pointer files instead of their content.')
  }
  return gaps
}

async function runSteps(
  phase: 'install' | 'build',
  steps: Step[],
  checkout: string,
  toolchain: Toolchain,
  log: BranchLog,
  emit: Emit,
  signal: AbortSignal
): Promise<void> {
  for (const [index, step] of steps.entries()) {
    signal.throwIfAborted()
    emit(phase, `${phase === 'install' ? 'Installing' : 'Building'} — ${step.run}`, steps.length > 1 ? Math.round((index / steps.length) * 100) : undefined)
    const ctx = { toolchain, cwd: step.cwd ? join(checkout, step.cwd) : checkout, log, signal }
    try {
      await run(step.run, ctx)
    } catch (error) {
      const retry = /^npm\s/.test(step.run) ? peerRetry(step.run, `${log.getErrors()}\n${log.getTail(80)}`) : undefined
      if (!retry || signal.aborted) throw error
      log.line('[install] npm could not reconcile peer dependencies (ERESOLVE): installing again as npm 6 did, with --legacy-peer-deps')
      await run(retry, ctx)
    }
  }
}

/**
 * npm 7 and later refuse a tree whose peer dependencies disagree (`ERESOLVE`), which older projects never had to
 * settle (gittok.dev): the same install, resolved as npm 6 did. Nothing else runs than what was approved.
 */
export function peerRetry(command: string, output: string): string | undefined {
  if (!/^npm\s+(?:install|i|ci)\b/.test(command) || /--(?:legacy-peer-deps|force)\b/.test(command)) return undefined
  return /\bERESOLVE\b/.test(output) ? `${command} --legacy-peer-deps` : undefined
}

// ── Environments ──────────────────────────────────────────────────────────────

async function keyOf(checkout: string, files: string[], salt: string[]): Promise<string | undefined> {
  const parts: string[] = []
  for (const file of files) {
    const path = join(checkout, file)
    if (existsSync(path)) parts.push(await sha256File(path))
  }
  return parts.length > 0 ? hashString([...parts, ...salt].join('\n')).slice(0, 32) : undefined
}

/**
 * The environment's key: the files that pin it, else the commands alone when they install packages
 * by name (`pip install streamlit`) — those still need a venv, uv's own Python refuses them (PEP 668).
 */
export async function pythonKeyOf(checkout: string, files: string[], salt: string[], steps: Step[]): Promise<string | undefined> {
  const pinned = await keyOf(checkout, files, salt)
  if (pinned || !steps.some((step) => PIP_STEP.test(step.run))) return pinned
  return hashString(['commands', ...salt].join('\n')).slice(0, 32)
}

function venvInterpreter(dir: string): string {
  return process.platform === 'win32'
    ? join(dir, 'Scripts', 'python.exe')
    : join(dir, 'bin', 'python')
}

/**
 * One environment per set of requirements, shared by every branch that pins the
 * same ones. uv hardlinks each wheel from a global cache, so a branch that
 * changes a single dependency gets a complete environment for almost no disk.
 * Called under the environment's lock, held until its packages are installed.
 */
async function ensureVenv(
  key: string,
  toolchain: Toolchain,
  log: BranchLog,
  emit: Emit,
  signal: AbortSignal
): Promise<string> {
  const dir = venvStore(key)
  const python = venvInterpreter(dir)

  if (existsSync(python)) {
    log.line(`[venv] ${key.slice(0, 8)} reused`)
    await ensureNoBrowser(dir)
    return python
  }
  emit('install', 'Creating the Python environment…')
  // Whatever an interrupted attempt left behind is started over.
  await removePath(dir)
  await mkdir(dirname(dir), { recursive: true })
  await run(`uv venv "${dir}" --python "${toolchain.python?.bin ?? 'python'}"`, {
    toolchain,
    cwd: dirname(dir),
    log,
    signal
  })
  if (!existsSync(python)) throw new Error(`Virtual environment not created at ${dir}`)
  await ensureNoBrowser(dir)
  return python
}

/** Several stores' locks, always taken in the same order — the environment's, then the tree's. */
function withLocks(keys: Array<string | undefined>, fn: () => Promise<void>): Promise<void> {
  const [first, ...rest] = keys.filter((key): key is string => !!key)
  return first ? withLock(first, () => withLocks(rest, fn)) : fn()
}

/**
 * Requirements naming the checkout or a folder of it — `-e .`, `./pkg`, `file:` — and install commands
 * such as `pip install -e .`: the environment then holds this branch's own code, or a link to its folder,
 * and no other branch can share it.
 */
/** `pip install`, `python -m pip install`, `uv pip install`. */
const PIP_STEP = /(^|[\s\\/])pip3?(\.exe)?\s+install(\s|$)/

export function branchBoundPython(checkout: string, files: string[], steps: Step[]): boolean {
  const local = /^(-e|--editable)(\s|=)|^\.{1,2}([\\/]|$)|(^|\s|@\s*)file:/
  for (const file of files) {
    let text = ''
    try {
      text = readFileSync(join(checkout, file), 'utf-8')
    } catch {
      continue
    }
    if (text.split(/\r?\n/).some((line) => local.test(line.trim()))) return true
  }
  return steps.some((step) => {
    const args = step.run.trim().split(/\s+/)
    // `pip install`, `python -m pip install`, `uv pip install`.
    const at = args.findIndex((arg, i) => arg === 'install' && /(^|[\\/])pip3?(\.exe)?$/.test(args[i - 1] ?? ''))
    return at !== -1 && args.slice(at + 1).some((arg) => arg === '-e' || arg.startsWith('--editable') || /^\.{1,2}([\\/]|$)|^file:/.test(arg))
  })
}

/** patch-package's patches and Prisma's schema change what an install writes as much as the lockfile. */
async function nodeInputs(checkout: string): Promise<string[]> {
  const inputs: string[] = []
  const schema = join(checkout, 'prisma', 'schema.prisma')
  if (existsSync(schema)) inputs.push(`prisma:${await sha256File(schema)}`)
  const patches = join(checkout, 'patches')
  if (!existsSync(patches)) return inputs
  for (const name of (await readdir(patches, { recursive: true })).sort()) {
    const path = join(patches, name)
    if ((await stat(path)).isFile()) inputs.push(`patch:${name.replace(/\\/g, '/')}:${await sha256File(path)}`)
  }
  return inputs
}

/**
 * npm workspaces whose packages got a node_modules of their own — versions the root could not
 * hoist — as paths relative to the checkout. Only folders really inside it: a pattern climbing
 * out (`../x`) or a link leading elsewhere would have the store copy, and later delete, a tree
 * that is not the project's.
 */
async function nestedTrees(checkout: string): Promise<string[]> {
  let workspaces: unknown
  try {
    workspaces = (JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf-8')) as { workspaces?: unknown }).workspaces
  } catch {
    return []
  }
  const patterns = Array.isArray(workspaces) ? workspaces : (workspaces as { packages?: unknown } | undefined)?.packages
  if (!Array.isArray(patterns)) return []
  const root = await realpath(checkout)
  const found = new Set<string>()
  for (const pattern of patterns) {
    if (typeof pattern !== 'string') continue
    const base = pattern.replace(/[\\/]\*\*?$/, '')
    const dirs = base === pattern
      ? [join(checkout, pattern)]
      : (await readdir(join(checkout, base), { withFileTypes: true }).catch(() => []))
          .filter((entry) => entry.isDirectory())
          .map((entry) => join(checkout, base, entry.name))
    for (const dir of dirs) {
      if (!(await lstat(join(dir, 'node_modules')).catch(() => undefined))?.isDirectory()) continue
      const inside = await within(root, dir)
      if (inside) found.add(inside)
    }
  }
  return [...found].sort()
}

/**
 * Every `electron` package of the tree whose binary is not there: Electron 44 and later download it at the
 * first `require('electron')`, not at install, and tools reading `path.txt` themselves stop first —
 * electron-vite says "Electron uninstall" (opencalque), a workspace's `electron .` exits silently (mockoon).
 */
export async function missingElectronBinaries(checkout: string): Promise<string[]> {
  const pnpmStore = join(checkout, 'node_modules', '.pnpm')
  const pnpm = (await readdir(pnpmStore).catch(() => [] as string[]))
    .filter((name) => name.startsWith('electron@'))
    .map((name) => join(pnpmStore, name, 'node_modules', 'electron'))
  const trees = ['', ...(await nestedTrees(checkout))].map((dir) => join(checkout, dir, 'node_modules', 'electron'))
  const root = await realpath(checkout).catch(() => checkout)
  const found = new Set<string>()
  for (const dir of [...trees, ...pnpm]) {
    // A package linked from outside the checkout (`file:`, `link:`) is not run from here: only the tree installed.
    const inside = await within(root, dir)
    const real = inside && join(root, inside)
    if (!real || !existsSync(join(real, 'install.js'))) continue
    const binary = await readFile(join(real, 'path.txt'), 'utf-8').catch(() => undefined)
    if (binary === undefined || !existsSync(join(real, 'dist', binary.trim()))) found.add(real)
  }
  return [...found]
}

async function fetchElectronBinaries(checkout: string, toolchain: Toolchain, log: BranchLog, signal: AbortSignal): Promise<void> {
  for (const dir of await missingElectronBinaries(checkout)) {
    log.line(`[install] fetching the Electron binary of ${relative(checkout, dir)}`)
    // Not fatal: the application may still fetch it as it starts, as without TryMyDev.
    await run('node install.js', { toolchain, cwd: dir, log, signal }).catch((err: unknown) => {
      signal.throwIfAborted()
      log.line(`[install] the Electron binary was not fetched: ${err instanceof Error ? err.message : String(err)}`)
    })
  }
}

/** `dir` relative to `root` (a real path) when it really lies below it, links resolved. */
async function within(root: string, dir: string): Promise<string | undefined> {
  const real = await realpath(dir).catch(() => undefined)
  if (!real) return undefined
  const inside = relative(root, real)
  return inside === '' || inside.startsWith('..') || isAbsolute(inside) ? undefined : inside
}

/**
 * npm runs the project's own postinstall and prepare at every install: they generate files into the
 * checkout — a Prisma client, patched packages, a built library — that a tree copied from the store
 * lacks. Run the same way on a cache hit, by the npm that would have run them.
 */
async function rootScripts(checkout: string, steps: Step[], toolchain: Toolchain, log: BranchLog, emit: Emit, signal: AbortSignal): Promise<void> {
  if (!steps.some((step) => /^npm\s+(install|i|ci)(\s|$)/.test(step.run.trim()))) return
  let scripts: Record<string, unknown> = {}
  try {
    scripts = (JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf-8')) as { scripts?: Record<string, unknown> }).scripts ?? {}
  } catch {
    return
  }
  for (const name of ['postinstall', 'prepare']) {
    if (typeof scripts[name] !== 'string') continue
    signal.throwIfAborted()
    emit('install', `Running the project's ${name} script`)
    await run(`npm run ${name}`, { toolchain, cwd: checkout, log, signal })
  }
}

function markerPath(kind: 'node' | 'venv', key: string): string {
  return kind === 'node' ? join(nodeCacheDir(key), '.installed') : join(venvStore(key), '.installed')
}

function isInstalled(nodeKey?: string, pythonKey?: string): boolean {
  if (!nodeKey && !pythonKey) return false
  if (nodeKey && !existsSync(markerPath('node', nodeKey))) return false
  if (pythonKey && !existsSync(markerPath('venv', pythonKey))) return false
  return true
}

/**
 * The install lands inside the checkout; a copy goes into the shared store, so the next branch
 * on the same lockfile installs nothing at all. Copies are hard links: a real directory in each
 * checkout, where a junction to the store showed TypeScript files outside the project.
 * When another branch completed the store meanwhile, that one is kept. Called under the store's lock.
 */
async function adoptNodeModules(checkout: string, key: string, nested: string[], log: BranchLog): Promise<boolean> {
  const local = join(checkout, 'node_modules')
  if (!existsSync(local) || (await lstat(local)).isSymbolicLink()) return false

  const marker = markerPath('node', key)
  if (existsSync(marker)) {
    log.line('[install] the shared cache was completed meanwhile — keeping this copy')
    return false
  }
  // Linked to the files every other tree shares first, so the copy below shares them too.
  await dedupeLogged(local, log)
  for (const dir of nested) await dedupeLogged(join(checkout, dir, 'node_modules'), log)
  log.line('[install] copying node_modules into the shared cache')
  const store = nodeModulesStore(key)
  const staging = `${store}.new`
  await removeTree(staging)
  await hardlinkTree(local, staging)
  await removeTree(store)
  await renameRetrying(staging, store)
  // Not read until the marker below exists: written in place.
  for (const dir of nested) {
    const to = join(nodeCacheDir(key), dir, 'node_modules')
    await removeTree(to)
    await hardlinkTree(join(checkout, dir, 'node_modules'), to, checkout, nodeCacheDir(key))
  }
  if (nested.length > 0) log.line(`[install] with the node_modules of ${nested.length} workspace package(s)`)
  writeJson(nestedList(key), nested)
  await writeFile(marker, key, 'utf-8')
  await writeFile(dedupedMarker(key), key, 'utf-8')
  return true
}

async function dedupeLogged(nodeModules: string, log: BranchLog): Promise<void> {
  const saved = await dedupeTree(nodeModules, filesStore())
  if (saved > 0) log.line(`[install] ${(saved / 1024 ** 2).toFixed(0)} MB already on disk for other projects — shared`)
}

/** yarn's tree, or a project without a lockfile, stays in the checkout; pnpm shares its files itself. */
async function dedupeOwnTree(nodeModules: string, log: BranchLog): Promise<void> {
  if (!existsSync(nodeModules) || existsSync(join(nodeModules, '.pnpm'))) return
  if ((await lstat(nodeModules)).isSymbolicLink()) return
  await dedupeLogged(nodeModules, log)
}

async function copyNodeModules(key: string, checkout: string): Promise<void> {
  const nodeModules = join(checkout, 'node_modules')
  await removeTree(nodeModules)
  await hardlinkTree(nodeModulesStore(key), nodeModules)
  const root = await realpath(checkout)
  for (const dir of readJson<string[]>(nestedList(key), [])) {
    // Same lockfile, same packages: one gone since has nowhere to put its tree, and a folder
    // turned into a link leading out of the checkout is not deleted through.
    if (!existsSync(join(checkout, dir, 'package.json')) || (await within(root, join(checkout, dir))) !== dir) continue
    const to = join(checkout, dir, 'node_modules')
    await removeTree(to)
    await hardlinkTree(join(nodeCacheDir(key), dir, 'node_modules'), to, nodeCacheDir(key), checkout)
  }
}

/** The submodule paths `.gitmodules` names, kept only when they stay inside the checkout. */
export function submodulePaths(checkout: string): string[] {
  const text = readText(checkout, '.gitmodules')
  if (!text) return []
  const paths = [...text.matchAll(/^[ \t]*path[ \t]*=([^\r\n]*)/gm)].map((m) => m[1].trim().replace(/\/+$/, ''))
  return [...new Set(paths.filter((path) => INSIDE.test(path)))].slice(0, SUBMODULES_MAX)
}

/**
 * Sources come as an archive, without history, and some builds ask git about them
 * (`git ls-tree`, `git describe`, `git submodule status`): they get a repository of one commit,
 * with each submodule's commit as a gitlink, its folder left as the archive gave it. Its hooks and
 * signing are switched off — the tester's global config must not run anything here. Without git,
 * the build still runs.
 */
export async function commitSources(
  checkout: string,
  sha: string,
  toolchain: Toolchain,
  log: BranchLog,
  gitlinks: Record<string, string> = {}
): Promise<void> {
  if (existsSync(join(checkout, '.git'))) return
  try {
    const dir = await ensureGit(log)
    const pathKey = Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH'
    const env = dir ? { [pathKey]: `${dir}${delimiter}${process.env[pathKey] ?? ''}` } : {}
    if (dir && !toolchain.pathDirs.includes(dir)) toolchain.pathDirs.push(dir)
    const config = [
      ['core.autocrlf', 'false'],
      ['core.longpaths', 'true'],
      ['core.hooksPath', join(checkout, '.git', 'hooks')],
      ['commit.gpgsign', 'false'],
      ['user.name', PRODUCT.name],
      ['user.email', 'trymydev@localhost']
    ].flatMap(([name, value]) => ['-c', `${name}=${value}`])
    await git(['init', '-q', '--template='], checkout, env)
    await git([...config, 'add', '--all'], checkout, env)
    for (const [path, commit] of Object.entries(gitlinks)) {
      // A folder the archive filled is the project's own files: left as they were added.
      if ((await readdir(join(checkout, path)).catch(() => [])).length) continue
      await git([...config, 'update-index', '--add', '--cacheinfo', `160000,${commit},${path}`], checkout, env)
      log.line(`[download] submodule ${path} recorded at ${commit.slice(0, 7)}, its folder left empty`)
    }
    await git([...config, 'commit', '-q', '--no-verify', '-m', sha], checkout, env)
    // Builds that read their version from the last tag (`git describe --tags`, Tabby) find one.
    const { version } = readJson<{ version?: unknown }>(join(checkout, 'package.json'), {})
    const tag = typeof version === 'string' && /^\d+\.\d+\.\d+[\w.+-]*$/.test(version) ? version : '0.0.0'
    await git([...config, 'tag', `v${tag}`], checkout, env)
    log.line('[download] sources committed into a git repository of their own')
  } catch (err) {
    log.line(`[download] the sources have no git repository: ${(err as Error).message}`)
    await removeTree(join(checkout, '.git'))
  }
}

const ENV_EXAMPLES = ['.env.example', '.env.sample', '.env.template', '.env.dist', '.env.default']

/**
 * `.env` is never committed, and the README says to copy the example first: a bundler such as
 * electron-vite inlines a missing variable as `undefined`, and hydra stopped at load on
 * `undefined.includes`. The repository's own example is copied, never overwriting a `.env`.
 */
export async function envFromExample(checkout: string, log: BranchLog): Promise<void> {
  const target = join(checkout, '.env')
  if (existsSync(target)) return
  const example = ENV_EXAMPLES.find((name) => existsSync(join(checkout, name)))
  if (!example) return
  const { text, filled } = withLocalSecrets(await readFile(join(checkout, example), 'utf-8'))
  await writeFile(target, text)
  log.line(`[download] .env copied from ${example}, as the project's README usually asks`)
  if (filled.length > 0) log.line(`[download] .env: ${filled.join(', ')} given a random local value`)
}

/** A secret the application signs with itself (sessions, tokens), never a key another service issued. */
const OWN_SECRET = /(?:^|_)(?:SECRET|SECRET_KEY|SECRET_KEY_BASE|SALT)$/
const ISSUED = /API|CLIENT|STRIPE|AWS|GITHUB|GOOGLE|OPENAI|S3|SMTP|MAIL/
/** What an example leaves for the developer to fill: nothing, or words saying so. */
const PLACEHOLDER = /^(?:|change[-_ ]?me.*|your[-_ ].*|replace[-_ ].*|x{3,}|<[^>]*>|\.{3}|secret)$/i

/**
 * An example's empty or placeholder session secret, given a random value: flask-mvc and cinemaempoa stop at start
 * when SECRET_KEY is empty. Only for this copy on the tester's machine — keys of other services stay as written.
 */
export function withLocalSecrets(example: string): { text: string; filled: string[] } {
  const filled: string[] = []
  // One line at a time: `[ \t]`, never `\s`, which would read an empty value on into the next line.
  const line = /^([ \t]*(?:export[ \t]+)?([A-Z][A-Z0-9_]*)[ \t]*=[ \t]*)(["']?)([^"'\r\n#]*?)\3([ \t]*(?:#[^\r\n]*)?)(?=\r?$)/gm
  const text = example.replace(line, (whole, head, name, quote, value, rest: string) => {
    if (!OWN_SECRET.test(name) || ISSUED.test(name) || !PLACEHOLDER.test(value.trim())) return whole
    filled.push(name)
    const comment = rest.startsWith('#') ? ` ${rest}` : rest
    return `${head}${quote}${randomBytes(32).toString('hex')}${quote}${comment}`
  })
  return { text, filled }
}

/**
 * The random values `envFromExample` wrote, for applications that never read `.env` (flask-mvc has no python-dotenv
 * and stops without SECRET_KEY): their environment gets them too. Nothing else of `.env` is passed.
 */
export async function localSecrets(checkout: string): Promise<Record<string, string>> {
  const example = ENV_EXAMPLES.find((name) => existsSync(join(checkout, name)))
  if (!example || !existsSync(join(checkout, '.env'))) return {}
  const { filled } = withLocalSecrets(await readFile(join(checkout, example), 'utf-8'))
  const written = await readFile(join(checkout, '.env'), 'utf-8')
  const values = [...written.matchAll(/^[ \t]*(?:export[ \t]+)?([A-Z][A-Z0-9_]*)[ \t]*=[ \t]*["']?([0-9a-f]{64})["']?(?![^\s#])/gm)]
  return Object.fromEntries(values.filter(([, name]) => filled.includes(name)).map(([, name, value]) => [name, value]))
}

/** Heavy directories that belong to the application rather than to one branch. */
async function linkShares(appId: string, checkout: string, manifest: Manifest): Promise<void> {
  for (const share of manifest.share ?? []) {
    await linkDir(join(checkout, share.path), appShared(appId, share.path))
  }
}

/** Marks the application's short folder as this profile's, so Storage knows whose it is — and removes it with the application. */
export function claimShortDir(appId: string): void {
  const short = shortDir(appId)
  if (existsSync(shortOwnerPath(short))) return
  mkdirSync(short, { recursive: true })
  writeJson(shortOwnerPath(short), { root: rootDir(), appId })
}
