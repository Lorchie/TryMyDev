import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { DEDUPE_MIN_BYTES, writeJson } from './fsx'
import {
  appDir,
  appSharedDir,
  branchDir,
  cacheDir,
  checkoutDir,
  formerCheckoutDir,
  dedupedMarker,
  filesStore,
  nodeCacheDir,
  nodeModulesStore,
  pythonsDir,
  registryPath,
  shortDir,
  shortOwnerPath,
  shortRoot,
  statePath,
  storeDir,
  venvStore
} from './paths'
import { CACHE_IDLE_MS, dedupeStores, ensureFreeSpace, prune, setIdleCachesAside, usage, type UsageEntry } from './storage'
import { cleanup, useUserData } from './testing'

const kind = process.platform === 'win32' ? 'junction' : 'dir'
const MAIN = 'main-00000001'
const GONE = 'gone-00000002'
const RUNS = 'runs-00000004'
let data: string
let legacy: string

function put(path: string, size = 4): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, 'x'.repeat(size))
}

function link(target: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true })
  symlinkSync(target, path, kind)
}

before(() => {
  data = useUserData()
  legacy = join(storeDir(), 'python')
  writeJson(registryPath(), {
    apps: [{ id: 'app', name: 'App', addedAt: '' }],
    branches: [
      { key: MAIN, appId: 'app', owner: 'o', repo: 'r', ref: 'main', addedAt: '' },
      { key: RUNS, appId: 'app', owner: 'o', repo: 'r', ref: 'runs', addedAt: '' }
    ]
  })
  writeJson(statePath('app', RUNS), { running: { pid: 1, image: 'electron.exe' } })
  writeJson(statePath('app', MAIN), { nodeKey: 'kept-node', pythonKey: 'kept-venv' })

  put(join(nodeModulesStore('kept-node'), 'dep', 'index.js'), 20_000)
  put(join(nodeModulesStore('stale-node'), 'dep', 'index.js'), 1_000)
  // npm workspaces link a package of the checkout into node_modules.
  link(join(checkoutDir('app', MAIN), 'packages', 'ui'), join(nodeModulesStore('stale-node'), 'ui'))
  put(join(checkoutDir('app', MAIN), 'packages', 'ui', 'index.js'))
  put(join(venvStore('stale-venv'), 'pyvenv.cfg'))
  mkdirSync(venvStore('kept-venv'), { recursive: true })
  writeFileSync(join(venvStore('kept-venv'), 'pyvenv.cfg'), `home = ${join(legacy, 'python-3.11.9')}\n`)

  put(join(storeDir(), 'node', 'node-22.23.2-win-x64', 'node.exe'))
  put(join(legacy, 'python-3.11.9', 'python.exe'), 100)
  put(join(pythonsDir(), 'cpython-3.13.7-windows-x86_64-none', 'python.exe'), 100)
  link(join(pythonsDir(), 'cpython-3.13.7-windows-x86_64-none'), join(pythonsDir(), 'cpython-3.13-windows-x86_64-none'))
  put(join(cacheDir('uv'), 'wheels', 'torch.whl'), 5_000)

  put(join(checkoutDir('app', MAIN), 'main.js'))
  link(nodeModulesStore('kept-node'), join(checkoutDir('app', MAIN), 'node_modules'))
  // Since node_modules became a copy made of hard links: the same file under a second name.
  mkdirSync(join(checkoutDir('app', MAIN), 'copied', 'dep'), { recursive: true })
  linkSync(join(nodeModulesStore('kept-node'), 'dep', 'index.js'), join(checkoutDir('app', MAIN), 'copied', 'dep', 'index.js'))

  // A branch dropped from the registry whose checkout still links to a store in use.
  put(join(checkoutDir('app', GONE), 'main.js'))
  link(nodeModulesStore('kept-node'), join(checkoutDir('app', GONE), 'node_modules'))
  put(join(branchDir('app', GONE), 'logs', 'start.log'))

  // Sources where versions before 2026-12-02 kept them: one branch stopped, one maybe still running from there.
  put(join(formerCheckoutDir('app', MAIN), 'main.js'))
  put(join(formerCheckoutDir('app', RUNS), 'main.js'))
  // A download under way, beside the checkout.
  put(join(`${checkoutDir('app', MAIN)}.new`, 'main.js'))

  // Short folders: the application's, one a removed application left, and one another
  // profile of the same user owns.
  put(join(shortDir('app'), 'ext', 'torch.pyd'), 3_000)
  writeJson(shortOwnerPath(shortDir('app')), { root: data, appId: 'app' })
  put(join(shortDir('removed'), 'ext', 'torch.pyd'))
  writeJson(shortOwnerPath(shortDir('removed')), { root: data, appId: 'removed' })
  put(join(shortRoot(), 'else', 'ext', 'torch.pyd'))
  writeJson(shortOwnerPath(join(shortRoot(), 'else')), { root: join(data, 'another-profile'), appId: 'removed' })

  // An application dropped from the registry, with shared data of its own.
  put(join(appSharedDir('removed'), 'models', 'model.bin'))
  link(join(appSharedDir('removed'), 'models'), join(checkoutDir('removed', 'main-00000003'), 'models'))
})

after(() => cleanup(data))

describe('usage', () => {
  it('reports what nothing references as unused, largest first', async () => {
    const entries = await usage()
    const find = (label: RegExp): { orphan: boolean } | undefined => entries.find((e) => label.test(e.label))

    assert.equal(find(/^Node dependencies · stale-no/)?.orphan, true)
    assert.equal(find(/^Node dependencies · kept-nod/)?.orphan, false)
    assert.equal(find(/^Python environments · stale-ve/)?.orphan, true)
    assert.equal(find(/^Python environments · kept-ven/)?.orphan, false)
    assert.equal(find(new RegExp(`^App · removed branch ${GONE}$`))?.orphan, true)
    assert.equal(find(new RegExp(`^App · sources of removed branch ${GONE}$`))?.orphan, true)
    assert.equal(entries.filter((e) => /sources kept by an earlier version/.test(e.label)).length, 1, 'never those of a branch that may run')
    assert.equal(find(/sources of removed branch .*\.new/), undefined, 'a download under way is no leftover')
    assert.equal(find(/^Removed application · removed$/)?.orphan, true)
    assert.equal(find(/^App · main$/)?.orphan, false)
    assert.equal(find(/^Runtime · node-22/)?.orphan, false)
    assert.equal(find(/^Download cache · uv$/)?.orphan, true)
    assert.equal(find(/^Runtime · Python \(earlier version\)$/)?.orphan, false, 'an environment still uses it')
    assert.equal(find(/^App · short-path folder$/)?.orphan, false)
    assert.equal(find(/^Removed application · removed · short-path folder$/)?.orphan, true)
    assert.equal(entries.some((e) => e.path === join(shortRoot(), 'else')), false, 'another profile owns it')
    for (let i = 1; i < entries.length; i++) assert.ok(entries[i - 1].bytes >= entries[i].bytes)
  })

  it('keeps a short folder a registered application maps to, whoever claimed it first', async () => {
    // Two applications sharing the four characters: the first claimant was removed, the other still uses it.
    const owner = shortOwnerPath(shortDir('app'))
    const kept = readFileSync(owner, 'utf-8')
    writeJson(owner, { root: data, appId: 'first-claimant' })
    try {
      const entries = await usage()
      assert.equal(entries.some((e) => /first-claimant · short-path folder/.test(e.label)), false)
    } finally {
      writeFileSync(owner, kept)
    }
  })

  it('groups what it reports: each application with its branches, then tools, environments, caches and leftovers', async () => {
    const entries = await usage()
    const group = (label: RegExp): Pick<UsageEntry, 'group' | 'appId' | 'key'> | undefined => {
      const entry = entries.find((e) => label.test(e.label))
      return entry && { group: entry.group, appId: entry.appId, key: entry.key }
    }

    assert.deepEqual(group(/^App · main$/), { group: 'App', appId: 'app', key: MAIN })
    assert.deepEqual(group(/^App · short-path folder$/), { group: 'App', appId: 'app', key: undefined })
    assert.equal(group(/^Runtime · node-22/)?.group, 'Tools')
    assert.equal(group(/^Node dependencies · kept-nod/)?.group, 'Environments')
    assert.equal(group(/^Download cache · uv$/)?.group, 'Download caches')
    assert.equal(group(/^Removed application · removed$/)?.group, 'Leftovers')
  })

  it('counts a runtime once, not again through the link uv makes to it', async () => {
    const pythons = (await usage()).filter((e) => e.label.startsWith('Runtime · cpython-3.13'))
    assert.deepEqual(pythons.map((e) => e.label), ['Runtime · cpython-3.13.7-windows-x86_64-none'])
  })

  it('does not count a store once more for each branch linking to it, by a junction or by hard links', async () => {
    const entries = await usage()
    const branch = entries.find((e) => e.label === 'App · main')
    assert.ok(branch && branch.bytes < 20_000, `branch counted ${branch?.bytes} bytes`)
    assert.ok((entries.find((e) => /^Node dependencies · kept-nod/.test(e.label))?.bytes ?? 0) >= 20_000, 'counted for the store')
  })
})

describe('prune', () => {
  it('removes unreferenced environments and leftover folders, never what a link points at', async () => {
    assert.ok((await prune()) > 0)

    assert.equal(existsSync(nodeCacheDir('stale-node')), false)
    assert.equal(existsSync(venvStore('stale-venv')), false)
    assert.equal(existsSync(branchDir('app', GONE)), false)
    assert.equal(existsSync(checkoutDir('app', GONE)), false)
    assert.equal(existsSync(formerCheckoutDir('app', MAIN)), false)
    assert.ok(existsSync(formerCheckoutDir('app', RUNS)), 'an application that may run from there keeps its sources')
    assert.ok(existsSync(`${checkoutDir('app', MAIN)}.new`), 'a download under way is kept')
    assert.equal(existsSync(appDir('removed')), false)
    assert.equal(existsSync(shortDir('removed')), false)
    assert.ok(existsSync(join(shortDir('app'), 'ext', 'torch.pyd')))
    assert.ok(existsSync(join(shortRoot(), 'else', 'ext', 'torch.pyd')), 'the folder of another profile is kept')

    assert.ok(existsSync(join(nodeModulesStore('kept-node'), 'dep', 'index.js')))
    assert.ok(existsSync(venvStore('kept-venv')))
    assert.ok(existsSync(join(checkoutDir('app', MAIN), 'main.js')))
    assert.ok(existsSync(join(checkoutDir('app', MAIN), 'packages', 'ui', 'index.js')), 'a workspace link is not followed')
    assert.ok(existsSync(join(storeDir(), 'node', 'node-22.23.2-win-x64', 'node.exe')), 'runtimes are kept')
    assert.ok(existsSync(legacy), 'an earlier Python still in use is kept')
    assert.ok(existsSync(cacheDir('uv')), 'caches only go when asked')
  })

  it('removes the earlier Python once no environment is built on it', async () => {
    writeFileSync(join(venvStore('kept-venv'), 'pyvenv.cfg'), 'home = C:\\elsewhere\n')
    const entry = (await usage()).find((e) => e.label === 'Runtime · Python (earlier version)')
    assert.equal(entry?.orphan, true)
    await prune()
    assert.equal(existsSync(legacy), false)
  })

  it('has nothing left to remove the next time', async () => {
    assert.equal(await prune(), 0)
  })

  it('removes the download caches when asked', async () => {
    assert.ok((await prune({ caches: true })) >= 5_000)
    assert.equal(existsSync(cacheDir('uv')), false)
  })

  it('keeps every environment while the state of a branch cannot be read', async () => {
    put(join(venvStore('orphan-venv'), 'pyvenv.cfg'))
    writeFileSync(statePath('app', MAIN), '{ torn')
    const entry = (await usage()).find((e) => e.label.startsWith('Python environments · orphan-v'))
    assert.equal(entry?.orphan, false, 'not offered for removal either')
    await prune()
    assert.ok(existsSync(venvStore('orphan-venv')))

    writeJson(statePath('app', MAIN), { nodeKey: 'kept-node', pythonKey: 'kept-venv' })
    await prune()
    assert.equal(existsSync(venvStore('orphan-venv')), false)
    assert.ok(existsSync(venvStore('kept-venv')))
  })
})

describe('setIdleCachesAside', () => {
  it('sets aside the caches nothing was added to for two weeks, and the next prune empties them', async () => {
    put(join(cacheDir('pip'), 'http', 'old.whl'), 3_000)
    put(join(cacheDir('npm'), '_cacache', 'fresh.tgz'))
    const old = new Date(Date.now() - CACHE_IDLE_MS - 60_000)
    for (const path of [join(cacheDir('pip'), 'http'), cacheDir('pip')]) utimesSync(path, old, old)

    assert.deepEqual(await setIdleCachesAside(), ['pip'])
    assert.equal(existsSync(cacheDir('pip')), false)
    assert.ok(existsSync(join(cacheDir('npm'), '_cacache', 'fresh.tgz')), 'a cache in use stays')
    assert.equal((await usage()).find((e) => e.label === 'Being cleaned up')?.orphan, true)

    assert.ok((await prune()) >= 3_000)
    assert.deepEqual(readdirSync(join(storeDir(), 'trash')), [])
  })
})

describe('ensureFreeSpace', () => {
  it('stops before an install the disk has no room for', async () => {
    await assert.rejects(ensureFreeSpace(data, Number.MAX_SAFE_INTEGER), /Only [\d.]+ GB are free on the disk holding .*Storage shows/)
    await ensureFreeSpace(data, 1)
  })

  it('lets a start go on where the free space cannot be known', async () => {
    await ensureFreeSpace(join(data, 'no', 'such', 'folder'), Number.MAX_SAFE_INTEGER)
  })
})

describe('dependency files shared between projects', () => {
  const ino = (path: string): bigint => statSync(path, { bigint: true }).ino

  it('links the trees installed before once, then sweeps what removed trees leave', async () => {
    for (const key of ['shared-a', 'shared-b']) {
      put(join(nodeModulesStore(key), 'lodash', 'index.js'), DEDUPE_MIN_BYTES)
      put(join(nodeModulesStore(key), `only-${key}`, 'index.js'))
      writeFileSync(join(nodeModulesStore(key), `only-${key}`, 'index.js'), `only in ${key}`)
      writeFileSync(join(nodeCacheDir(key), '.installed'), key)
    }
    put(join(nodeModulesStore('half-done'), 'lodash', 'index.js'), DEDUPE_MIN_BYTES)

    assert.equal(await dedupeStores(), DEDUPE_MIN_BYTES)
    assert.equal(ino(join(nodeModulesStore('shared-a'), 'lodash', 'index.js')), ino(join(nodeModulesStore('shared-b'), 'lodash', 'index.js')))
    assert.ok(existsSync(dedupedMarker('shared-b')))
    assert.equal(existsSync(dedupedMarker('half-done')), false, 'an unfinished install is left alone')
    assert.equal(await dedupeStores(), 0, 'once only')

    // Nothing references these trees: prune removes them, then the files they shared.
    await prune()
    assert.equal(existsSync(nodeCacheDir('shared-a')), false)
    assert.deepEqual(readdirSync(filesStore()).flatMap((dir) => readdirSync(join(filesStore(), dir))), [])
  })
})
