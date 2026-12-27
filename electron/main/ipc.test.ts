import assert from 'node:assert/strict'
import { clipboard, dialog, ipcMain, nativeTheme } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { hostname, userInfo } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { writeJson } from './fsx'
import { registerIpc } from './ipc'
import { appLogPath, registryPath } from './paths'
import { cleanup, tempDir, until, useUserData } from './testing'

type Handler = (event: { sender: { id: number }; senderFrame: { url: string } }, ...args: unknown[]) => Promise<unknown>
const handlers = (ipcMain as unknown as { handlers: Map<string, Handler> }).handlers
const HOME = 'file:///C:/Program%20Files/TryMyDev/resources/app.asar/out/renderer/index.html'
const callFrom = (url: string, channel: string, sender: number, ...args: unknown[]): Promise<unknown> =>
  handlers.get(channel)!({ sender: { id: sender }, senderFrame: { url } }, ...args)
const call = (channel: string, sender: number, ...args: unknown[]): Promise<unknown> =>
  callFrom(`${HOME}#storage`, channel, sender, ...args)

let data: string
/** Somewhere a tester may choose: not inside TryMyDev's own folders. */
let outside: string

before(() => {
  data = useUserData()
  outside = tempDir('trymydev-chosen-')
  writeJson(registryPath(), {
    apps: [
      { id: 'o-r', name: 'r', repo: 'o/r', addedAt: '' },
      { id: 'o-other', name: 'other', repo: 'o/other', addedAt: '' },
      {
        id: 'o-tool',
        name: 'Tool',
        repo: 'o/tool',
        addedAt: '',
        manifest: {
          name: 'Tool',
          start: { mode: 'electron' },
          folders: [{ id: 'extensions', label: 'Extensions', own: '{shared}/extensions', use: 'own' }]
        }
      },
      {
        id: 'o-flow',
        name: 'Flow',
        repo: 'o/flow',
        addedAt: '',
        manifest: {
          name: 'Flow',
          start: { mode: 'electron' },
          folders: [
            {
              id: 'workflows',
              label: 'Workflows',
              own: '{shared}/workflows',
              installed: { file: '{appData}/Flow/settings.json', key: 'workflowsDir', usual: '{documents}/Flow/workflows' },
              use: 'own'
            }
          ]
        }
      }
    ],
    branches: [{ key: 'main-00000000', appId: 'o-r', owner: 'o', repo: 'r', ref: 'main', addedAt: '' }]
  })
  registerIpc(() => ({ webContents: { id: 7, send: () => undefined }, isDestroyed: () => false }) as never, HOME)
})
after(() => cleanup(data, outside))

describe('IPC', () => {
  it('answers the TryMyDev window', async () => {
    assert.equal(((await call('apps:list', 7)) as unknown[]).length, 4)
  })

  it("lets the tester pick an application's folder through the system's picker, and go back to TryMyDev's", async () => {
    const stubDialog = dialog as unknown as { openPath?: string }
    const ours = [{ id: 'extensions', label: 'Extensions', path: join(data, 'apps', 'o-tool', 'shared', 'extensions'), source: 'own', chosen: false }]
    assert.deepEqual(await call('apps:folders', 7, 'o-tool'), ours)

    stubDialog.openPath = undefined
    assert.deepEqual(await call('apps:chooseFolder', 7, 'o-tool', 'extensions'), ours, 'cancelled')

    stubDialog.openPath = join(outside, 'D', 'extensions')
    assert.deepEqual(await call('apps:chooseFolder', 7, 'o-tool', 'extensions'), [
      { id: 'extensions', label: 'Extensions', path: join(outside, 'D', 'extensions'), source: 'custom', chosen: true }
    ])
    assert.deepEqual(await call('apps:useFolder', 7, 'o-tool', 'extensions', 'own'), ours, 'the manifest choice is stored as none')
    const saved = JSON.parse(readFileSync(registryPath(), 'utf-8')) as { apps: { id: string; folders?: unknown }[] }
    assert.equal(saved.apps.find((a) => a.id === 'o-tool')?.folders, undefined)

    stubDialog.openPath = join(data, 'apps', 'o-tool', 'branches', 'main-00000000')
    await assert.rejects(call('apps:chooseFolder', 7, 'o-tool', 'extensions'), /belongs to TryMyDev/)
    assert.deepEqual(await call('apps:folders', 7, 'o-tool'), ours, 'nothing saved')
    stubDialog.openPath = undefined

    await assert.rejects(call('apps:useFolder', 7, 'o-tool', 'extensions', 'installed'), /Tool is not installed on this computer/)
    await assert.rejects(call('apps:useFolder', 7, 'o-tool', 'extensions', 'C:\\Windows'), /no folder "C:\\Windows"/)
    await assert.rejects(call('apps:chooseFolder', 7, 'o-tool', 'models'), /has no folder models/)
    await assert.rejects(call('apps:useFolder', 7, 'o-r', 'extensions', 'own'), /has no folder extensions/)
    await assert.rejects(call('apps:chooseFolder', 8, 'o-tool', 'extensions'), /Refused apps:chooseFolder/)
  })

  it("switches between TryMyDev's folder and the installed application's, found again in the main process", async () => {
    const installed = join(outside, 'Documents', 'Flow', 'workflows')
    writeJson(join(data, 'Flow', 'settings.json'), { workflowsDir: installed })
    const ours = join(data, 'apps', 'o-flow', 'shared', 'workflows')
    assert.deepEqual(await call('apps:folders', 7, 'o-flow'), [
      { id: 'workflows', label: 'Workflows', path: ours, source: 'own', chosen: false, installed }
    ])
    assert.deepEqual(await call('apps:useFolder', 7, 'o-flow', 'workflows', 'installed'), [
      { id: 'workflows', label: 'Workflows', path: installed, source: 'installed', chosen: true, installed }
    ])
    assert.deepEqual(await call('apps:useFolder', 7, 'o-flow', 'workflows', 'own'), [
      { id: 'workflows', label: 'Workflows', path: ours, source: 'own', chosen: false, installed }
    ])
  })

  it('refuses a call from any other page, and logs it', async () => {
    await assert.rejects(call('apps:list', 8), /Refused apps:list/)
    await until(() => existsSync(appLogPath()) && readFileSync(appLogPath(), 'utf-8').includes('[ipc] apps:list failed'))
  })

  it('refuses another file loaded in the TryMyDev window, such as one dropped on it', async () => {
    await assert.rejects(callFrom('file:///C:/Users/tester/Downloads/page.html', 'apps:list', 7), /Refused apps:list/)
    await assert.rejects(callFrom('https://example.com/', 'apps:list', 7), /Refused apps:list/)
  })

  it('records an approval only for the application the branch belongs to', async () => {
    await assert.rejects(call('manifest:approve', 7, 'o-other', 'hash', 'main-00000000'), /not a branch of o-other/)
  })

  it('approves nothing the tester was not shown', async () => {
    await assert.rejects(call('manifest:approve', 7, 'o-r', 'made-up', 'main-00000000'), /no longer the one shown/)
    const saved = JSON.parse(readFileSync(registryPath(), 'utf-8')) as { apps: { id: string; approvals?: unknown[] }[] }
    assert.equal(saved.apps.find((a) => a.id === 'o-r')?.approvals, undefined)
  })

  it("reveals TryMyDev's own files only", async () => {
    await assert.rejects(call('shell:showItem', 7, 'C:\\Windows\\System32\\calc.exe'), /not a TryMyDev file/)
    await assert.rejects(call('shell:showItem', 7, data), /not a TryMyDev file/)
    await call('shell:showItem', 7, join(data, 'apps', 'o-r', 'branches', 'main-00000000', 'logs', 'run.log'))
  })

  it('switches a preference, and nothing else', async () => {
    assert.deepEqual(await call('settings:get', 7), {
      githubToken: false,
      githubTokenRejected: false,
      autoCleanup: true,
      overlay: true,
      agent: false,
      updates: true,
      theme: 'dark'
    })
    assert.deepEqual(await call('settings:setPreference', 7, 'overlay', false), {
      githubToken: false,
      githubTokenRejected: false,
      autoCleanup: true,
      overlay: false,
      agent: false,
      updates: true,
      theme: 'dark'
    })
    await assert.rejects(call('settings:setPreference', 7, 'githubToken', true), /Unknown setting/)
    await call('settings:setPreference', 7, 'overlay', true)
  })

  it('sets the appearance, and hands it to the window', async () => {
    assert.equal(((await call('settings:setTheme', 7, 'light')) as { theme: string }).theme, 'light')
    assert.equal(nativeTheme.themeSource, 'light')
    await assert.rejects(call('settings:setTheme', 7, 'sepia'), /Unknown appearance/)
    await call('settings:setTheme', 7, 'dark')
  })

  it('copies through the main process, the window being sandboxed', async () => {
    await call('app:copy', 7, 'the report')
    assert.equal((clipboard as unknown as { text: string }).text, 'the report')
  })

  it('checks branches on GitHub without a token only when asked, one application at a time', async () => {
    const realFetch = globalThis.fetch
    const asked: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      asked.push(String(input))
      return new Response('a'.repeat(40))
    }) as typeof fetch
    try {
      await call('branches:refresh', 7, undefined, true)
      assert.deepEqual(asked, [], 'an automatic check without a token costs nothing')
      await call('branches:refresh', 7, 'o-other')
      assert.deepEqual(asked, [], 'another application has no branch')
      await call('branches:refresh', 7, 'o-r')
      assert.equal(asked.length, 1)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('opens only web addresses in the browser', async () => {
    const opened = (await import('electron')).shell as unknown as { opened: string[] }
    await call('shell:openExternal', 7, 'file:///C:/Windows/System32/calc.exe')
    await call('shell:openExternal', 7, 'https://github.com/Comfy-Org/ComfyUI')
    assert.deepEqual(opened.opened, ['https://github.com/Comfy-Org/ComfyUI'])
  })

  it('tells its version, and copies the system without the user or host name', async () => {
    assert.equal(await call('app:version', 7), '0.0.0-test')
    await call('app:copySystemInfo', 7)
    const text = (clipboard as unknown as { text: string }).text
    assert.match(text, /^TryMyDev: 0\.0\.0-test\nSystem: .+\nGPU: NVIDIA GeForce RTX 5070/)
    assert.ok(!text.includes(hostname()) && !text.includes(userInfo().username), text)
  })

  it('opens an issue without a report for a failure it no longer knows', async () => {
    const opened = (await import('electron')).shell as unknown as { opened: string[] }
    const before = opened.opened.length
    assert.deepEqual(await call('report:openIssue', 7, 'main-00000000'), { reported: false, copied: false })
    const url = new URL(opened.opened[before])
    assert.equal(url.origin + url.pathname, 'https://github.com/Lorchie/TryMyDev/issues/new')
    assert.equal(url.searchParams.get('template'), '1-repo-wont-start.yml')
    assert.equal(url.searchParams.get('source'), 'https://github.com/o/r/tree/main')
    assert.equal(url.searchParams.get('report'), null)
    assert.equal(url.searchParams.get('step'), null)
  })
})
