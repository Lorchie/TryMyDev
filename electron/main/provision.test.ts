import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { after, before, describe, it } from 'node:test'
import * as tar from 'tar'
import { git, UNTRACKED_LIMIT } from './local-git'
import { BranchLog } from './logger'
import { manifestHash } from './manifest'
import { appsDir, checkoutDir, nodeCacheDir, nodeModulesStore } from './paths'
import { ApprovalRequired, archiveGaps, extractSources, branchBoundPython, commitSources, envFromExample, localSecrets, withLocalSecrets, missingElectronBinaries, nextWay, peerRetry, provision, pythonKeyOf, readState, submodulePaths, type Attempts } from './provision'
import * as registry from './registry'
import { setGithubToken } from './settings'
import { cleanup, installFakeNode, platformSlug, tempDir, useUserData } from './testing'
import type { App, Manifest } from './types'

// The whole pipeline against a fake GitHub: approval, sources, runtime, shared
// dependency store, build, cache and cancellation.

const INSTALL = `const fs = require('fs')
fs.mkdirSync('node_modules/dep', { recursive: true })
fs.writeFileSync('node_modules/dep/index.js', 'module.exports = "from dep"')
fs.appendFileSync(process.env.INSTALL_COUNTER, 'x')`
const BUILD = `require('fs').writeFileSync('built.txt', require('dep'))`

const realFetch = globalThis.fetch
const heads = new Map<string, string>()
const tarballs = new Map<string, Buffer>()
let tarballCalls = 0
let githubDown = false
/** Set: GitHub never answers for the head commit. */
let githubSlow = false
/** Set: GitHub lists an artifact for the commit, and fails to serve it. */
let artifactZip: string | undefined

let data: string
let work: string
let counter: string
let manifest: Manifest
let app: App

const sha = (char: string): string => char.repeat(40)
const installs = (): string => readFileSync(counter, 'utf-8')

async function publish(ref: string, commit: string, lock = '{"lockfileVersion":3}', extra: Record<string, string> = {}): Promise<void> {
  const top = `o-r-${commit.slice(0, 7)}`
  const root = join(work, `src-${commit.slice(0, 7)}`)
  mkdirSync(join(root, top), { recursive: true })
  writeFileSync(join(root, top, 'package-lock.json'), lock)
  writeFileSync(join(root, top, 'install.js'), INSTALL)
  writeFileSync(join(root, top, 'build.js'), BUILD)
  for (const [name, text] of Object.entries(extra)) {
    mkdirSync(dirname(join(root, top, name)), { recursive: true })
    writeFileSync(join(root, top, name), text)
  }
  const file = join(work, `${commit.slice(0, 7)}.tar.gz`)
  await tar.c({ gzip: true, file, cwd: root }, [top])
  tarballs.set(commit, readFileSync(file))
  heads.set(ref, commit)
}

async function prepare(ref: string, signal = new AbortController().signal): Promise<{ key: string; events: string[] }> {
  const branch = registry.addBranch(app.id, { kind: 'github' as const, owner: 'o', repo: 'r', ref })
  const events: string[] = []
  await provision(
    registry.getApp(app.id),
    branch,
    new BranchLog(app.id, branch.key),
    (step, message) => events.push(`${step}: ${message}`),
    signal
  )
  return { key: branch.key, events }
}

/** A run of at most 10 seconds, where a wait that never ends would hold the test run. */
const within = <T>(work: Promise<T>): Promise<T> =>
  Promise.race([work, new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('still waiting')), 10_000).unref())])

/** An application of its own, approved: a run of one of its branches, by ref. */
function ownApp(repo: string, m: Manifest): (ref: string) => Promise<{ key: string; events: string[] }> {
  const own = registry.addApp(`o/${repo}`, m)
  registry.approveApp(own.id, manifestHash(m), { kind: 'github' as const, owner: 'o', repo, ref: 'main' })
  return async (ref) => {
    const branch = registry.addBranch(own.id, { kind: 'github' as const, owner: 'o', repo, ref })
    const events: string[] = []
    await provision(registry.getApp(own.id), branch, new BranchLog(own.id, branch.key), (step, message) => events.push(`${step}: ${message}`), new AbortController().signal)
    return { key: branch.key, events }
  }
}

const approve = (m: Manifest): void => registry.approveApp(app.id, manifestHash(m), { kind: 'github' as const, owner: 'o', repo: 'r', ref: 'main' })

before(async () => {
  data = useUserData()
  work = tempDir()
  counter = join(work, 'installs')
  writeFileSync(counter, '')
  installFakeNode('22.23.2')

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input)
    if (githubDown) return new Response('down', { status: 503, statusText: 'Service Unavailable' })
    const commit = url.match(/\/commits\/(?:refs\/heads\/)?([^/]+)$/)
    if (commit) {
      if (githubSlow) return new Promise<Response>(() => undefined)
      const head = heads.get(decodeURIComponent(commit[1]))
      return head ? new Response(head) : new Response('{}', { status: 404, statusText: 'Not Found' })
    }
    if (url.startsWith('https://raw.githubusercontent.com/o/r/HEAD/')) {
      if (url.endsWith('/package-lock.json')) return new Response('{"lockfileVersion":3}')
      if (url.endsWith('/install.js')) return new Response(INSTALL)
      if (url.endsWith('/build.js')) return new Response(BUILD)
      return new Response('404: Not Found', { status: 404 })
    }
    if (artifactZip !== undefined && /\/actions\/artifacts\?/.test(url)) {
      const artifact = { id: 7, size_in_bytes: 10, expired: false, archive_download_url: 'https://api.github.com/artifact/7/zip', workflow_run: { head_sha: sha('d') } }
      return new Response(JSON.stringify({ artifacts: [artifact] }))
    }
    if (url.endsWith('/artifact/7/zip')) return new Response(artifactZip ?? '', { status: 500, statusText: 'Server Error' })
    const tarball = url.match(/\/tarball\/(\w+)$/)
    if (tarball) {
      tarballCalls++
      const body = tarballs.get(tarball[1])
      return body ? new Response(body) : new Response('', { status: 404 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }) as typeof fetch

  manifest = {
    name: 'Fake',
    runtime: { node: '22' },
    install: [{ run: 'node install.js' }],
    build: [{ run: 'node build.js' }],
    start: { mode: 'command', run: 'node -e 0' },
    env: { INSTALL_COUNTER: counter }
  }
  app = registry.addApp('o/r', manifest)
  await publish('main', sha('a'))
})

after(async () => {
  globalThis.fetch = realFetch
  await cleanup(work, data)
})

describe('provision', () => {
  it('stops for approval before running anything', async () => {
    const branch = registry.addBranch(app.id, { kind: 'github' as const, owner: 'o', repo: 'r', ref: 'main' })
    await assert.rejects(
      provision(registry.getApp(app.id), branch, new BranchLog(app.id, branch.key), () => undefined, new AbortController().signal),
      (err: unknown) => {
        assert.ok(err instanceof ApprovalRequired)
        assert.deepEqual(err.approval.commands, ['node install.js', 'node build.js', 'node -e 0'])
        return true
      }
    )
    assert.equal(installs(), '')
    assert.equal(tarballCalls, 1)
    assert.ok(existsSync(join(checkoutDir(app.id, branch.key), 'install.js')))
    assert.equal(readState(app.id, branch.key).builtSha, undefined)
  })

  it('once approved, installs into the shared store and builds, without downloading again', async () => {
    approve(manifest)
    const { key } = await prepare('main')
    const state = readState(app.id, key)
    const checkout = checkoutDir(app.id, key)

    assert.equal(tarballCalls, 1)
    assert.equal(installs(), 'x')
    assert.equal(state.builtSha, sha('a'))
    assert.ok(state.nodeKey)
    assert.ok(existsSync(join(nodeCacheDir(state.nodeKey), '.installed')))
    assert.ok(existsSync(join(nodeModulesStore(state.nodeKey), 'dep', 'index.js')))
    assert.equal(lstatSync(join(checkout, 'node_modules')).isSymbolicLink(), false, 'a real directory, not a junction')
    assert.equal(readFileSync(join(checkout, 'built.txt'), 'utf-8'), 'from dep')
  })

  it('gives the archived sources a git repository of one commit', async () => {
    const { key } = await prepare('main')
    const checkout = checkoutDir(app.id, key)
    assert.equal(await git(['rev-list', '--count', 'HEAD'], checkout), '1')
    assert.ok((await git(['ls-tree', '--name-only', 'HEAD'], checkout)).split('\n').includes('package-lock.json'))
    assert.match(await git(['describe', '--tags'], checkout), /^v\d+\.\d+\.\d+/)
  })

  it('starts at once when the branch has not moved', async () => {
    const { events } = await prepare('main')
    assert.ok(events.includes(`done: Already up to date (${sha('a').slice(0, 7)}) — starting now`), events.join('\n'))
    assert.equal(installs(), 'x')
    assert.equal(tarballCalls, 1)
  })

  it('starts the cached build when GitHub cannot be reached', async () => {
    githubDown = true
    try {
      const { events } = await prepare('main')
      assert.ok(events.some((e) => e.startsWith('done: Already up to date')))
    } finally {
      githubDown = false
    }
  })

  it('prepares a checkout again when its node_modules is gone, instead of starting it broken', async () => {
    const { key } = await prepare('main')
    const checkout = checkoutDir(app.id, key)
    // What a temporary-files cleaner or an antivirus leaves behind.
    rmSync(join(checkout, 'node_modules'), { recursive: true, force: true })
    const { events } = await prepare('main')
    assert.ok(!events.some((e) => e.startsWith('done: Already up to date')), events.join('\n'))
    assert.equal(installs(), 'x', 'copied from the store, not installed again')
    assert.ok(existsSync(join(checkout, 'node_modules', 'dep', 'index.js')))
  })

  it('downloads and builds a new commit, reusing the installed dependencies', async () => {
    await publish('main', sha('b'))
    const { key, events } = await prepare('main')
    assert.equal(tarballCalls, 2)
    assert.equal(installs(), 'x')
    assert.ok(events.includes('install: Dependencies already cached'))
    assert.equal(readState(app.id, key).builtSha, sha('b'))
    assert.ok(existsSync(join(checkoutDir(app.id, key), 'built.txt')))
  })

  it('installs nothing for another branch on the same lockfile', async () => {
    await publish('feature', sha('c'))
    const main = readState(app.id, registry.addBranch(app.id, { kind: 'github' as const, owner: 'o', repo: 'r', ref: 'main' }).key)
    const { key } = await prepare('feature')

    assert.equal(installs(), 'x')
    assert.equal(readState(app.id, key).nodeKey, main.nodeKey)
    const copied = statSync(join(checkoutDir(app.id, key), 'node_modules', 'dep', 'index.js'))
    assert.equal(copied.ino, statSync(join(nodeModulesStore(main.nodeKey!), 'dep', 'index.js')).ino, 'hard links of the store')
  })

  it('gives a different lockfile its own environment', async () => {
    await publish('upgrade', sha('d'), '{"lockfileVersion":3,"packages":{"dep":"2"}}')
    const main = readState(app.id, registry.addBranch(app.id, { kind: 'github' as const, owner: 'o', repo: 'r', ref: 'main' }).key)
    const { key } = await prepare('upgrade')
    assert.equal(installs(), 'xx')
    assert.notEqual(readState(app.id, key).nodeKey, main.nodeKey)
  })

  it('asks again when the commands change, then installs a separate environment', async () => {
    const changed: Manifest = { ...manifest, install: [...(manifest.install ?? []), { run: 'node -e 0' }] }
    registry.addApp('o/r', changed)
    const before = readState(app.id, registry.addBranch(app.id, { kind: 'github' as const, owner: 'o', repo: 'r', ref: 'main' }).key)

    await assert.rejects(prepare('main'), ApprovalRequired)
    approve(changed)
    const { key } = await prepare('main')

    assert.equal(installs(), 'xxx')
    assert.notEqual(readState(app.id, key).nodeKey, before.nodeKey)
    assert.equal(tarballCalls, 4, 'the commit already on disk is not downloaded again')
  })

  it('uses the runtime from the store', async () => {
    const branch = registry.addBranch(app.id, { kind: 'github' as const, owner: 'o', repo: 'r', ref: 'main' })
    const { toolchain } = await provision(
      registry.getApp(app.id),
      branch,
      new BranchLog(app.id, branch.key),
      () => undefined,
      new AbortController().signal
    )
    assert.equal(toolchain.node?.id, `node-22.23.2-${platformSlug}`)
  })

  it('explains an unknown branch that was never built', async () => {
    await assert.rejects(prepare('missing'), /Cannot find o\/r on GitHub/)
  })

  it('stops a cancelled job before it runs anything', async () => {
    await publish('cancelled', sha('e'), '{"lockfileVersion":3,"cancelled":true}')
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(prepare('cancelled', controller.signal), { name: 'AbortError' })
    assert.equal(installs(), 'xxx')
  })

  it('skips the steps meant for other machines', async () => {
    process.env.TRYMYDEV_GPU = 'none'
    try {
      const gated: Manifest = {
        ...manifest,
        install: [{ run: 'node -e "process.exit(9)"', when: { gpu: 'nvidia' } }, ...(manifest.install ?? [])]
      }
      registry.addApp('o/r', gated)
      approve(gated)
      await publish('gated', sha('f'), '{"lockfileVersion":3,"gated":true}')
      await prepare('gated')
      assert.equal(installs(), 'xxxx')
    } finally {
      delete process.env.TRYMYDEV_GPU
    }
  })

  it('asks again before running the same manifest on code from another repository', async () => {
    await publish('stranger', sha('9'))
    const branch = registry.addBranch(app.id, { kind: 'github' as const, owner: 'stranger', repo: 'r', ref: 'stranger' })
    await assert.rejects(
      provision(registry.getApp(app.id), branch, new BranchLog(app.id, branch.key), () => undefined, new AbortController().signal),
      (err: unknown) => {
        assert.ok(err instanceof ApprovalRequired)
        assert.equal(err.approval.foreign, true)
        assert.equal(err.approval.repo, 'stranger/r')
        assert.equal(err.approval.upstream, 'o/r')
        assert.deepEqual(err.approval.warnings, [])
        return true
      }
    )
    assert.equal(installs(), 'xxxx', 'nothing ran')
  })

  it('builds a local folder as it is, uncommitted changes included, without GitHub', async () => {
    const clone = join(work, 'local clone')
    mkdirSync(clone)
    await git(['init', '-q', '-b', 'main'], clone)
    for (const [key, value] of [['user.email', 'tester@example.com'], ['user.name', 'Tester'], ['commit.gpgsign', 'false']]) {
      await git(['config', key, value], clone)
    }
    writeFileSync(join(clone, 'package-lock.json'), '{"lockfileVersion":3}')
    writeFileSync(join(clone, 'install.js'), INSTALL)
    writeFileSync(join(clone, 'build.js'), BUILD)
    await git(['add', '.'], clone)
    await git(['commit', '-q', '-m', 'first'], clone)
    const commit = await git(['rev-parse', 'main'], clone)

    const own = registry.addApp('o/clone-test', { ...manifest, name: 'Clone' })
    githubDown = true
    const calls = tarballCalls
    try {
      const source = { kind: 'local' as const, path: clone }
      const branch = registry.addBranch(own.id, source)
      const run = (b = branch): Promise<unknown> =>
        provision(registry.getApp(own.id), b, new BranchLog(own.id, b.key), () => undefined, new AbortController().signal)

      let hash = ''
      await assert.rejects(run(), (err: unknown) => {
        assert.ok(err instanceof ApprovalRequired, 'approved for o/r, not for this folder')
        assert.equal(err.approval.local, true)
        assert.equal(err.approval.repo, clone)
        assert.equal(err.approval.foreign, false)
        hash = err.approval.manifestHash
        return true
      })
      registry.approveApp(own.id, hash, source)
      await run()
      const installed = installs()
      assert.equal(readState(own.id, branch.key).builtSha, commit)
      assert.equal(readFileSync(join(checkoutDir(own.id, branch.key), 'built.txt'), 'utf-8'), 'from dep')

      writeFileSync(join(clone, 'build.js'), `require('fs').writeFileSync('built.txt', 'uncommitted')`)
      await run()
      assert.notEqual(readState(own.id, branch.key).builtSha, commit)
      assert.equal(readFileSync(join(checkoutDir(own.id, branch.key), 'built.txt'), 'utf-8'), 'uncommitted')
      assert.equal(tarballCalls, calls, 'nothing downloaded')
      assert.equal(installs(), installed, 'the dependencies of the same lockfile are reused')

      const lines: string[] = []
      const again = new BranchLog(own.id, branch.key)
      again.onLine((line) => lines.push(line))
      await provision(registry.getApp(own.id), branch, again, () => undefined, new AbortController().signal)
      assert.match(lines.join('\n'), /unchanged[\s\S]*already built/, 'an unchanged folder starts at once')

      // A refusal of the folder is read, never covered by the cached build.
      writeFileSync(join(clone, 'weights.bin'), Buffer.alloc(4096))
      const limit = UNTRACKED_LIMIT.bytes
      UNTRACKED_LIMIT.bytes = 1024
      try {
        await assert.rejects(run(), /untracked file[\s\S]*weights\.bin/)
      } finally {
        UNTRACKED_LIMIT.bytes = limit
      }
    } finally {
      githubDown = false
    }
  })

  it("compares a fork's install files with the official repository before asking", async () => {
    await publish('fork-branch', sha('e'))
    const branch = registry.addBranch(app.id, { kind: 'github' as const, owner: 'someone', repo: 'r', ref: 'fork-branch' })
    await assert.rejects(
      provision(registry.getApp(app.id), branch, new BranchLog(app.id, branch.key), () => undefined, new AbortController().signal),
      (err: unknown) => {
        assert.ok(err instanceof ApprovalRequired)
        assert.equal(err.approval.foreign, true)
        assert.deepEqual(err.approval.install, { against: 'o/r', changes: [] }, 'same lockfile, nothing else to compare')
        return true
      }
    )
  })

  it("asks again when an approved fork's next commit changes its install files", async () => {
    // The manifest of the first tests, which others replaced.
    registry.addApp('o/r', manifest)
    await publish('fork-next', sha('f'))
    const branch = registry.addBranch(app.id, { kind: 'github' as const, owner: 'other', repo: 'r', ref: 'fork-next' })
    const run = (): Promise<unknown> =>
      provision(registry.getApp(app.id), branch, new BranchLog(app.id, branch.key), () => undefined, new AbortController().signal)
    let digest = ''
    let hash = ''
    await assert.rejects(run(), (err: unknown) => {
      assert.ok(err instanceof ApprovalRequired)
      assert.equal(err.approval.installChanged, false)
      digest = err.approval.installDigest ?? ''
      hash = err.approval.manifestHash
      return true
    })
    registry.approveApp(app.id, hash, branch, undefined, digest)
    await run()

    // Same manifest, same lockfile: only a gyp file npm would build by itself, running its commands.
    await publish('fork-next', sha('9'), undefined, { 'binding.gyp': "{'targets':[{'target_name':'x','sources':['<!(calc)']}]}" })
    await assert.rejects(run(), (err: unknown) => {
      assert.ok(err instanceof ApprovalRequired)
      assert.equal(err.approval.installChanged, true)
      assert.deepEqual(
        err.approval.install?.changes.map((c) => c.file),
        ['binding.gyp']
      )
      return true
    })
  })

  it('builds the APK here when the artifact GitHub Actions built cannot be fetched', async () => {
    const m: Manifest = {
      name: 'Phone',
      runtime: { node: '22' },
      build: [{ run: `node -e "require('fs').mkdirSync('out');require('fs').writeFileSync('out/app.apk','')"` }],
      start: { mode: 'android', apk: 'out', artifact: 'apk' }
    }
    const own = registry.addApp('o/phone', m)
    const commit = sha('d')
    await publish('phone', commit)
    const src = { kind: 'github' as const, owner: 'o', repo: 'phone', ref: 'phone' }
    registry.approveApp(own.id, manifestHash(m), src)
    setGithubToken('ghp_test')
    artifactZip = 'broken'
    try {
      const branch = registry.addBranch(own.id, src)
      const lines: string[] = []
      const log = new BranchLog(own.id, branch.key)
      log.onLine((line) => lines.push(line))
      await provision(registry.getApp(own.id), branch, log, () => undefined, new AbortController().signal)
      const state = readState(own.id, branch.key)
      assert.equal(state.builtSha, commit)
      assert.equal(state.apk, undefined, 'the APK built here is installed')
      assert.ok(existsSync(join(checkoutDir(own.id, branch.key), 'out', 'app.apk')))
      assert.match(lines.join('\n'), /\[prebuilt\][^\n]*building the APK here/)
    } finally {
      setGithubToken(undefined)
      artifactZip = undefined
    }
  })

  it('stops at once when cancelled while GitHub is slow to answer', async () => {
    githubSlow = true
    try {
      const controller = new AbortController()
      const preparing = prepare('main', controller.signal)
      setTimeout(() => controller.abort(), 100)
      await assert.rejects(within(preparing), { name: 'AbortError' })
    } finally {
      githubSlow = false
    }
  })

  it('starts nothing from the cache once cancelled', async () => {
    approve(manifest)
    await prepare('main')
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(prepare('main', controller.signal), { name: 'AbortError' })
  })

  it('installs a lockfile once when two branches ask for it together', async () => {
    const slow = join(work, 'slow-installs')
    writeFileSync(slow, '')
    const run = ownApp('slow', {
      name: 'Slow',
      runtime: { node: '22' },
      install: [{ run: 'node slow.js' }],
      start: { mode: 'command', run: 'node -e 0' },
      env: { SLOW: slow }
    })
    const script = `setTimeout(() => { const fs = require('fs'); fs.mkdirSync('node_modules/dep', { recursive: true }); fs.writeFileSync('node_modules/dep/index.js', ''); fs.appendFileSync(process.env.SLOW, 'x') }, 1500)`
    await publish('slow-1', sha('1'), '{"lockfileVersion":3,"slow":true}', { 'slow.js': script })
    await publish('slow-2', sha('2'), '{"lockfileVersion":3,"slow":true}', { 'slow.js': script })
    const [one, two] = await Promise.all([run('slow-1'), run('slow-2')])
    assert.equal(readFileSync(slow, 'utf-8'), 'x')
    for (const { key } of [one, two]) assert.ok(existsSync(join(checkoutDir(registry.getBranch(key).appId, key), 'node_modules', 'dep', 'index.js')))
  })

  it("keeps another branch's store when the Electron of its own copy is missing", async () => {
    Object.defineProperty(process.versions, 'electron', { value: '42.4.1', configurable: true })
    // The install plays another branch completing the store meanwhile: this one keeps its copy.
    const claim = `const fs = require('fs'), path = require('path')
fs.mkdirSync('node_modules/dep', { recursive: true })
const branches = fs.readdirSync(process.env.APPS).map((a) => path.join(process.env.APPS, a, 'branches', path.basename(process.cwd()), 'state.json'))
const key = JSON.parse(fs.readFileSync(branches.find((f) => fs.existsSync(f)), 'utf-8')).nodeKey
fs.mkdirSync(path.join(process.env.NODE_DEPS, key), { recursive: true })
fs.writeFileSync(path.join(process.env.NODE_DEPS, key, '.installed'), key)`
    const run = ownApp('desk', {
      name: 'Desk',
      runtime: { node: '22' },
      install: [{ run: 'node claim.js' }],
      start: { mode: 'electron' },
      env: { NODE_DEPS: dirname(nodeCacheDir('x')), APPS: appsDir() }
    })
    try {
      await publish('desk', sha('3'), '{"lockfileVersion":3,"desk":true}', {
        'claim.js': claim,
        'package.json': JSON.stringify({ devDependencies: { electron: '1.0.0' } })
      })
      let key = ''
      await assert.rejects(
        run('desk').catch((err: Error) => {
          key = registry.branches().find((b) => b.kind === 'github' && b.repo === 'desk')!.key
          throw err
        }),
        /Command failed/
      )
      const nodeKey = readState(registry.getBranch(key).appId, key).nodeKey!
      assert.ok(existsSync(join(nodeCacheDir(nodeKey), '.installed')), "the other branch's store stays complete")
    } finally {
      delete (process.versions as Record<string, string | undefined>).electron
    }
  })

  it('installs per commit a tree with node_modules outside the root: a step in a subfolder', async () => {
    const run = ownApp('sub', { ...manifest, name: 'Sub', install: [{ run: 'node install.js', cwd: 'web' }], build: [] })
    await publish('sub', sha('4'), '{"lockfileVersion":3,"sub":true}', { 'web/install.js': INSTALL })
    const { key } = await run('sub')
    const appId = registry.getBranch(key).appId
    assert.equal(readState(appId, key).nodeKey, undefined)
    assert.ok(existsSync(join(checkoutDir(appId, key), 'web', 'node_modules', 'dep', 'index.js')))
  })

  it('caches a workspace whose packages got node_modules of their own, and nothing outside the checkout', async () => {
    const ws = `const fs = require('fs')
fs.mkdirSync('node_modules/dep', { recursive: true })
fs.mkdirSync('packages/a/node_modules/old', { recursive: true })
fs.writeFileSync('packages/a/node_modules/old/index.js', '')`
    const outside = join(work, 'outside')
    mkdirSync(join(outside, 'node_modules', 'theirs'), { recursive: true })
    writeFileSync(join(outside, 'node_modules', 'theirs', 'index.js'), 'keep')
    const run = ownApp('mono', { ...manifest, name: 'Mono', install: [{ run: 'node ws.js' }], build: [] })
    // A first commit tells where the checkout is, so that a workspace pattern can climb out of it.
    await publish('mono', 'ef'.repeat(20), '{"lockfileVersion":3,"probe":true}', { 'ws.js': '' })
    const first = await run('mono')
    const climb = relative(checkoutDir(registry.getBranch(first.key).appId, first.key), outside).replace(/\\/g, '/')
    const workspaces = ['packages/*', climb]
    const files = { 'ws.js': ws, 'package.json': JSON.stringify({ workspaces }), 'packages/a/package.json': '{"name":"a"}' }
    await publish('mono', sha('5'), '{"lockfileVersion":3,"mono":true}', files)
    await run('mono')
    await publish('mono', sha('6'), '{"lockfileVersion":3,"mono":true}', files)
    const { key, events } = await run('mono')
    assert.ok(events.includes('install: Dependencies already cached'), events.join('\n'))
    const checkout = checkoutDir(registry.getBranch(key).appId, key)
    assert.ok(existsSync(join(checkout, 'packages', 'a', 'node_modules', 'old', 'index.js')))
    const nodeKey = readState(registry.getBranch(key).appId, key).nodeKey!
    assert.deepEqual(JSON.parse(readFileSync(join(nodeCacheDir(nodeKey), 'nested.json'), 'utf-8')), [join('packages', 'a')])
    assert.equal(readFileSync(join(outside, 'node_modules', 'theirs', 'index.js'), 'utf-8'), 'keep')
  })

  it('gives patch-package patches and a Prisma schema their own environment', async () => {
    const run = ownApp('patched', { ...manifest, name: 'Patched' })
    const lock = '{"lockfileVersion":3,"patched":true}'
    const keyAt = async (commit: string, extra: Record<string, string>): Promise<string | undefined> => {
      await publish('patched', commit, lock, extra)
      const { key } = await run('patched')
      return readState(registry.getBranch(key).appId, key).nodeKey
    }
    const plain = await keyAt(sha('7'), {})
    const patched = await keyAt(sha('8'), { 'patches/dep+1.0.0.patch': '--- a\n+++ b\n' })
    const prisma = await keyAt('a1'.repeat(20), { 'patches/dep+1.0.0.patch': '--- a\n+++ b\n', 'prisma/schema.prisma': 'model A { id Int @id }' })
    assert.notEqual(plain, patched)
    assert.notEqual(patched, prisma)
  })

  it("runs the project's own postinstall when its dependencies come from the cache", async () => {
    const hooks = join(work, 'hooks')
    writeFileSync(hooks, '')
    const run = ownApp('hooks', {
      name: 'Hooks',
      runtime: { node: '22' },
      install: [{ run: 'npm install --dangerously-allow-all-scripts' }],
      start: { mode: 'command', run: 'node -e 0' },
      env: { HOOKS: hooks }
    })
    const files = {
      'package.json': JSON.stringify({ name: 'hooks', version: '1.0.0', scripts: { postinstall: 'node gen.js' } }),
      'gen.js': `const fs = require('fs'); fs.mkdirSync('node_modules/dep', { recursive: true }); fs.writeFileSync('generated.txt', 'made'); fs.appendFileSync(process.env.HOOKS, 'x')`
    }
    const lock = JSON.stringify({ name: 'hooks', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'hooks', version: '1.0.0' } } })
    await publish('hooks', 'bc'.repeat(20), lock, files)
    await run('hooks')
    await publish('hooks', 'cb'.repeat(20), lock, files)
    const { key, events } = await run('hooks')
    assert.ok(events.includes('install: Dependencies already cached'), events.join('\n'))
    assert.equal(readFileSync(join(checkoutDir(registry.getBranch(key).appId, key), 'generated.txt'), 'utf-8'), 'made')
    assert.equal(readFileSync(hooks, 'utf-8'), 'xx')
  })
})

describe('branchBoundPython', () => {
  it('tells an environment holding the checkout itself, which no other branch can share', async () => {
    const dir = tempDir()
    const bound = (requirements: string, steps: string[] = []): boolean => {
      writeFileSync(join(dir, 'requirements.txt'), requirements)
      return branchBoundPython(dir, ['requirements.txt'], steps.map((run) => ({ run })))
    }
    try {
      assert.equal(bound('requests==2.32.3\n-r other.txt\ntorch --index-url https://download.pytorch.org/whl/cu128\n'), false)
      assert.equal(bound('-e .\n'), true)
      assert.equal(bound('--editable ./plugins/a\n'), true)
      assert.equal(bound('./vendor/pkg\n'), true)
      assert.equal(bound('mypkg @ file:///opt/src/mypkg\n'), true)
      assert.equal(bound('requests\n', ['pip install -r requirements.txt']), false)
      assert.equal(bound('requests\n', ['pip install -e .']), true)
      assert.equal(bound('requests\n', ['uv pip install --editable ./sdk']), true)
      assert.equal(bound('requests\n', ['pip install .']), true)
    } finally {
      await cleanup(dir)
    }
  })
})

describe('nextWay', () => {
  const lines: string[] = []
  const log = { line: (l: string) => lines.push(l), write: () => undefined, getTail: () => '', lineCount: 0, linesSince: () => [] } as never
  const node = (code: string): string => `node -e "${code}"`
  const count = (file: string): string => node(`require('fs').appendFileSync('${file}', 'x')`)
  const fresh = (): Attempts => ({ built: new Set(), failed: new Set(), launched: new Set(), tried: [] })
  const ways = (manifest: Manifest, attempts = fresh()) => ({
    checkout: tempDir(),
    manifest,
    attempts,
    toolchain: { pathDirs: [dirname(process.execPath)] }
  })
  const signal = new AbortController().signal

  it('builds once for every start that shares the build, and tries the starts without it only after it failed', async () => {
    const ok = ways({
      name: 'x',
      build: [{ run: count('built') }],
      start: { mode: 'electron' },
      fallbacks: [
        { build: [{ run: count('built') }], start: { mode: 'command', run: 'npm start' } },
        { start: { mode: 'electron' } },
        { start: { mode: 'command', run: 'npm start' } }
      ]
    })
    assert.equal(await nextWay(ok, 0, log, () => undefined, signal), 0)
    assert.equal(await nextWay(ok, 1, log, () => undefined, signal), 1)
    assert.equal(readFileSync(join(ok.checkout, 'built'), 'utf-8'), 'x', 'the second start reuses the build')
    assert.equal(await nextWay(ok, 2, log, () => undefined, signal), undefined, 'the same starts without the build were tried already')

    const broken = ways({ ...ok.manifest, build: [{ run: node('process.exit(3)') }], fallbacks: [
      { build: [{ run: node('process.exit(3)') }], start: { mode: 'command', run: 'npm start' } },
      { start: { mode: 'electron' } }
    ] })
    assert.equal(await nextWay(broken, 0, log, () => undefined, signal), 2, 'a failed build is not run again')
    assert.equal(broken.attempts.failure?.step, 'build')
    assert.match(String((broken.attempts.failure?.error as Error).message), /exit code 3/)
  })

  it('starts a cached build from the way that worked, and gives up when none is left', async () => {
    const attempts = fresh()
    attempts.launched.add(JSON.stringify({ mode: 'electron' }))
    attempts.built.add('[]')
    const one = ways({ name: 'x', start: { mode: 'electron' }, fallbacks: [{ start: { mode: 'electron' } }] }, attempts)
    assert.equal(await nextWay(one, 1, log, () => undefined, signal), undefined)
  })
})

describe('archiveGaps', () => {
  it('warns about what GitHub archives leave out: submodules and Git LFS content', async () => {
    const plain = tempDir()
    const gappy = tempDir()
    writeFileSync(join(gappy, '.gitmodules'), '[submodule "vendor/lib"]\n')
    writeFileSync(join(gappy, '.gitattributes'), '*.safetensors filter=lfs diff=lfs merge=lfs -text\n')
    try {
      assert.deepEqual(archiveGaps(plain), [])
      const gaps = archiveGaps(gappy)
      assert.equal(gaps.length, 2)
      assert.match(gaps[0], /submodules/)
      assert.match(gaps[1], /Git LFS/)
    } finally {
      await cleanup(plain, gappy)
    }
  })
})

describe('envFromExample', () => {
  it("copies the project's example to .env, and never overwrites one", async () => {
    const dir = tempDir()
    const log = { line: () => undefined } as unknown as BranchLog
    try {
      await envFromExample(dir, log)
      assert.equal(existsSync(join(dir, '.env')), false)
      writeFileSync(join(dir, '.env.example'), 'MAIN_VITE_API_URL=\n')
      await envFromExample(dir, log)
      assert.equal(readFileSync(join(dir, '.env'), 'utf-8'), 'MAIN_VITE_API_URL=\n')
      writeFileSync(join(dir, '.env'), 'MINE=1\n')
      await envFromExample(dir, log)
      assert.equal(readFileSync(join(dir, '.env'), 'utf-8'), 'MINE=1\n')
    } finally {
      await cleanup(dir)
    }
  })
})

describe('localSecrets', () => {
  it('gives the application the values written for it, and nothing else of .env', async () => {
    const dir = tempDir()
    const log = { line: () => undefined } as unknown as BranchLog
    try {
      assert.deepEqual(await localSecrets(dir), {})
      writeFileSync(join(dir, '.env.example'), 'SECRET_KEY=\nexport JWT_SECRET="change-me"\nSTRIPE_SECRET_KEY=\nPORT=8080\n')
      await envFromExample(dir, log)
      const secrets = await localSecrets(dir)
      assert.deepEqual(Object.keys(secrets), ['SECRET_KEY', 'JWT_SECRET'])
      assert.match(secrets.SECRET_KEY, /^[0-9a-f]{64}$/)
      assert.ok(readFileSync(join(dir, '.env'), 'utf-8').includes(secrets.SECRET_KEY))
      writeFileSync(join(dir, '.env'), 'SECRET_KEY=the tester wrote this\n')
      assert.deepEqual(await localSecrets(dir), {})
    } finally {
      await cleanup(dir)
    }
  })
})

describe('withLocalSecrets', () => {
  it("fills an example's empty or placeholder session secrets, never another service's keys", () => {
    const example = [
      'SECRET_KEY=',
      'export JWT_SECRET="change-me"',
      "DJANGO_SECRET_KEY='your-secret-key-here'",
      'NEXTAUTH_SECRET=   # openssl rand -base64 32',
      'SESSION_SECRET=kept-as-written',
      'STRIPE_SECRET_KEY=',
      'OPENAI_API_KEY=',
      'GITHUB_CLIENT_SECRET=',
      'DATABASE_URL=sqlite:///db.sqlite3'
    ].join('\n')
    const { text, filled } = withLocalSecrets(example)
    assert.deepEqual(filled, ['SECRET_KEY', 'JWT_SECRET', 'DJANGO_SECRET_KEY', 'NEXTAUTH_SECRET'])
    const lines = text.split('\n')
    assert.match(lines[0], /^SECRET_KEY=[0-9a-f]{64}$/)
    assert.match(lines[1], /^export JWT_SECRET="[0-9a-f]{64}"$/)
    assert.match(lines[2], /^DJANGO_SECRET_KEY='[0-9a-f]{64}'$/)
    assert.match(lines[3], /^NEXTAUTH_SECRET=\s*[0-9a-f]{64} # openssl/, "its comment kept")
    assert.deepEqual(lines.slice(4), example.split('\n').slice(4))
  })
})

describe('peerRetry', () => {
  it('installs again with --legacy-peer-deps only after npm refused the peer dependencies (gittok.dev)', () => {
    const eresolve = 'npm error code ERESOLVE\nnpm error ERESOLVE unable to resolve dependency tree'
    assert.equal(peerRetry('npm install --dangerously-allow-all-scripts', eresolve), 'npm install --dangerously-allow-all-scripts --legacy-peer-deps')
    assert.equal(peerRetry('npm ci', eresolve), 'npm ci --legacy-peer-deps')
    assert.equal(peerRetry('npm install', 'npm error gyp ERR! not ok'), undefined, 'another failure')
    assert.equal(peerRetry('npm install --legacy-peer-deps', eresolve), undefined, 'already asked')
    assert.equal(peerRetry('pnpm install', eresolve), undefined)
    assert.equal(peerRetry('npm run build', eresolve), undefined)
  })
})

describe('missingElectronBinaries', () => {
  // removeTree unlinks a junction before deleting: the folder outside stays until its own turn.
  const dirs: string[] = []
  after(() => cleanup(...dirs))
  const folder = (): string => {
    const dir = realpathSync.native(tempDir())
    dirs.push(dir)
    return dir
  }

  it('finds every Electron of the tree whose binary is not there, hoisted, in a workspace or in pnpm’s store', async () => {
    const dir = folder()
    const electron = (path: string, binary?: string): string => {
      const pkg = join(dir, path)
      mkdirSync(pkg, { recursive: true })
      writeFileSync(join(pkg, 'install.js'), '')
      if (binary) {
        writeFileSync(join(pkg, 'path.txt'), binary)
        mkdirSync(join(pkg, 'dist'), { recursive: true })
        writeFileSync(join(pkg, 'dist', binary), '')
      }
      return pkg
    }
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }))
    const hoisted = electron('node_modules/electron')
    const member = electron('packages/app/node_modules/electron')
    const pnpm = electron('node_modules/.pnpm/electron@44.7.0/node_modules/electron')
    electron('node_modules/.pnpm/electron@39.0.0/node_modules/electron', 'electron.exe')
    const listed = (await missingElectronBinaries(dir)).map((p) => relative(dir, p)).sort()
    assert.deepEqual(listed, [hoisted, pnpm, member].map((p) => relative(dir, p)).sort())

    writeFileSync(join(hoisted, 'path.txt'), 'electron.exe')
    assert.ok((await missingElectronBinaries(dir)).some((p) => relative(dir, p) === relative(dir, hoisted)), 'path.txt without its binary')
  })

  it('never runs an install.js linked from outside the checkout', async () => {
    const dir = folder()
    const outside = folder()
    writeFileSync(join(outside, 'install.js'), '')
    mkdirSync(join(dir, 'node_modules'), { recursive: true })
    symlinkSync(outside, join(dir, 'node_modules', 'electron'), 'junction')
    assert.deepEqual(await missingElectronBinaries(dir), [])
  })
})

describe('pythonKeyOf', () => {
  it('keys on the pinning files, else on the commands when they pip install by name', async () => {
    const dir = tempDir('tmd-pykey-')
    try {
      const steps = (...runs: string[]) => runs.map((run) => ({ run }))
      const byName = await pythonKeyOf(dir, ['requirements.txt'], ['py', 'a'], steps('pip install streamlit opencv-python-headless'))
      assert.match(byName ?? '', /^[0-9a-f]{32}$/)
      assert.notEqual(await pythonKeyOf(dir, ['requirements.txt'], ['py', 'b'], steps('pip install streamlit')), byName)
      assert.ok(await pythonKeyOf(dir, [], ['py'], steps('python -m pip install x')))
      assert.ok(await pythonKeyOf(dir, [], ['py'], steps('uv pip install x')))
      assert.equal(await pythonKeyOf(dir, ['requirements.txt'], ['py'], steps('npm install', 'pipx run x')), undefined)
      writeFileSync(join(dir, 'requirements.txt'), 'streamlit\n')
      assert.notEqual(await pythonKeyOf(dir, ['requirements.txt'], ['py', 'a'], steps('pip install streamlit opencv-python-headless')), byName)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('submodules in the one-commit repository', () => {
  it('reads the paths .gitmodules names, inside the checkout only', () => {
    const dir = tempDir('tmd-gitmodules-')
    try {
      writeFileSync(
        join(dir, '.gitmodules'),
        [
          '[submodule "mailsync"]\r',
          '\tpath = mailsync\r',
          '\turl = https://x/y',
          '[submodule "b"]',
          '  path=libs/b/ ',
          '[submodule "c"]',
          '\tpath = ../outside',
          '[submodule "d"]',
          '\tpath = /abs',
          '[submodule "e"]',
          '\tpath = mailsync',
          ''
        ].join('\n')
      )
      assert.deepEqual(submodulePaths(dir), ['mailsync', 'libs/b'])
      rmSync(join(dir, '.gitmodules'))
      assert.deepEqual(submodulePaths(dir), [])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("records a submodule's commit as a gitlink, as `git submodule status` reads it", async () => {
    const own = registry.addApp('o/submodules')
    const branch = registry.addBranch(own.id, { kind: 'github', owner: 'o', repo: 'submodules', ref: 'main' })
    const dir = tempDir('tmd-gitlink-')
    try {
      mkdirSync(join(dir, 'mailsync'))
      mkdirSync(join(dir, 'filled'))
      writeFileSync(join(dir, 'filled', 'kept.txt'), 'own file')
      writeFileSync(join(dir, '.gitmodules'), '[submodule "mailsync"]\n\tpath = mailsync\n\turl = https://example.invalid/mailsync\n')
      const commit = 'ab'.repeat(20)
      await commitSources(dir, 'c'.repeat(40), { pathDirs: [] }, new BranchLog(own.id, branch.key), { mailsync: commit, filled: commit })
      const status = await git(['submodule', 'status', './mailsync'], dir)
      assert.match(status, new RegExp(`^-${commit} mailsync`))
      assert.match(await git(['ls-files'], dir), /filled\/kept\.txt/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('extractSources', () => {
  /** A tar archive written by hand: entries tar's own writer would never make. */
  function crafted(entries: Array<{ name: string; type?: '0' | '1' | '2' | '5'; link?: string; body?: string }>): Buffer {
    const blocks: Buffer[] = []
    for (const { name, type = '0', link = '', body = '' } of entries) {
      const data = Buffer.from(body)
      const header = Buffer.alloc(512)
      const field = (offset: number, length: number, value: string): void => void header.write(value.slice(0, length), offset, 'utf8')
      field(0, 100, name)
      field(100, 8, type === '5' ? '0000755\0' : '0000644\0')
      field(108, 8, '0000000\0')
      field(116, 8, '0000000\0')
      field(124, 12, data.length.toString(8).padStart(11, '0') + '\0')
      field(136, 12, '00000000000\0')
      field(148, 8, '        ')
      field(156, 1, type)
      field(157, 100, link)
      field(257, 8, 'ustar\x0000')
      let sum = 0
      for (const byte of header) sum += byte
      field(148, 8, sum.toString(8).padStart(6, '0') + '\0 ')
      blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512))
    }
    return Buffer.concat([...blocks, Buffer.alloc(1024)])
  }

  it('writes nothing outside its folder, whatever the archive says', async () => {
    const root = tempDir()
    const outside = join(root, 'outside')
    const secret = join(outside, 'secret.txt')
    const abs = (p: string): string => p.replace(/\\/g, '/')
    const cases: Record<string, Parameters<typeof crafted>[0]> = {
      'a path climbing out': [{ name: 'repo/../../outside/climbed.txt', body: 'x' }],
      'an absolute path': [{ name: abs(join(outside, 'absolute.txt')), body: 'x' }],
      'a hard link out, then written through': [
        { name: 'repo/hard', type: '1', link: abs(secret) },
        { name: 'repo/hard', body: 'overwritten' }
      ],
      'a relative hard link out, then written through': [
        { name: 'repo/hard2', type: '1', link: 'repo/../../outside/secret.txt' },
        { name: 'repo/hard2', body: 'overwritten' }
      ],
      'a symbolic link out, then written through': [
        { name: 'repo/link', type: '2', link: abs(outside) },
        { name: 'repo/link/through.txt', body: 'x' }
      ],
      'a chain of symbolic links out, then written through': [
        { name: 'repo/a', type: '2', link: 'b' },
        { name: 'repo/b', type: '2', link: '../../outside' },
        { name: 'repo/a/chained.txt', body: 'x' }
      ],
      'a folder, swapped for a link out, then written through': [
        { name: 'repo/d/', type: '5' },
        { name: 'repo/d', type: '2', link: abs(outside) },
        { name: 'repo/d/swapped.txt', body: 'x' }
      ]
    }
    try {
      mkdirSync(outside)
      writeFileSync(secret, 'secret')
      for (const [what, entries] of Object.entries(cases)) {
        const archive = join(root, 'sources.tar')
        const dir = join(root, 'staging', String(Object.keys(cases).indexOf(what)))
        mkdirSync(dir, { recursive: true })
        writeFileSync(archive, crafted(entries))
        const lines: string[] = []
        await extractSources(archive, dir, { line: (text: string) => lines.push(text) } as unknown as BranchLog).catch(() => undefined)
        assert.deepEqual(readdirSync(outside), ['secret.txt'], `${what}: ${lines.join(' | ')}`)
        assert.equal(readFileSync(secret, 'utf8'), 'secret', what)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
