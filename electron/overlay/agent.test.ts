import assert from 'node:assert/strict'
import { BrowserWindow } from 'electron'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { AgentTarget } from './agent'
import { Journal } from './journal'

interface StubDebugger {
  attached: boolean
  emit: (method: string, params: unknown) => void
  sent: Array<{ method: string; params: unknown }>
  answer: (method: string, params: unknown) => unknown
}
interface StubWindow {
  id: number
  title: string
  focusedWindow: boolean
  webContents: { debugger: StubDebugger; throttling: boolean }
  destroy(): void
}

const dir = mkdtempSync(join(tmpdir(), 'tmd-agent-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const log = join(dir, 'logs', '2026-09-23.log')

function setUp(): { target: AgentTarget; window: StubWindow; journal: Journal } {
  const journal = new Journal({ home: 'C:\\Users\\Jerome', hostname: 'DESK-1' })
  const target = new AgentTarget(
    { page: 'overlay.html', preload: 'overlay.js', label: 'Modly · dev', report: { source: 'lightningpixel/modly@dev', log } },
    journal
  )
  const window = new BrowserWindow({ width: 1280, height: 800, title: 'Modly' }) as unknown as StubWindow
  window.focusedWindow = true
  target.add(window as unknown as BrowserWindow, { take: async () => undefined })
  return { target, window, journal }
}

describe('AgentTarget', () => {
  it('lists the windows it was given, and forgets a closed one', async () => {
    const { target, window } = setUp()
    assert.deepEqual(await target.handle({ op: 'windows' }), [{ id: window.id, title: 'Modly', focused: true }])
    window.destroy()
    assert.deepEqual(await target.handle({ op: 'windows' }), [])
    await assert.rejects(target.handle({ op: 'cdp', window: window.id, method: 'DOM.enable' }), /it was closed/)
  })

  it('attaches the debugger once, as the window is watched, and keeps a page running behind other windows', async () => {
    const { target, window } = setUp()
    assert.equal(window.webContents.debugger.attached, true)
    assert.equal(window.webContents.throttling, false)
    window.webContents.debugger.answer = (method) => (method === 'Page.captureScreenshot' ? { data: 'UE5H' } : {})
    assert.deepEqual(await target.handle({ op: 'cdp', window: window.id, method: 'Page.captureScreenshot' }), { data: 'UE5H' })
    await target.handle({ op: 'cdp', window: window.id, method: 'DOM.enable' })
    assert.deepEqual(
      window.webContents.debugger.sent.map((s) => s.method),
      ['Network.enable', 'Page.captureScreenshot', 'DOM.enable']
    )
  })

  it('journals the requests that failed, masked, and nothing for the others', async () => {
    const { target, window } = setUp()
    const d = window.webContents.debugger
    const sent = (id: string, url: string, type: string): void =>
      d.emit('Network.requestWillBeSent', { requestId: id, type, request: { method: 'POST', url } })
    sent('1', 'http://127.0.0.1:8765/api/generate?token=abc123', 'Fetch')
    d.emit('Network.responseReceived', { requestId: '1', type: 'Fetch', response: { status: 500, statusText: 'Internal Server Error' } })
    sent('2', 'http://127.0.0.1:8765/api/ok', 'Fetch')
    d.emit('Network.responseReceived', { requestId: '2', type: 'Fetch', response: { status: 200 } })
    sent('3', 'http://127.0.0.1:8765/api/models', 'XHR')
    d.emit('Network.loadingFailed', { requestId: '3', errorText: 'net::ERR_CONNECTION_REFUSED' })
    sent('4', 'http://127.0.0.1:8765/api/aborted', 'Fetch')
    d.emit('Network.loadingFailed', { requestId: '4', errorText: 'net::ERR_ABORTED', canceled: true })
    const journal = (await target.handle({ op: 'journal' })) as { errors: Array<{ text: string }> }
    const texts = journal.errors.map((e) => e.text)
    assert.equal(texts.length, 2, texts.join(' | '))
    assert.ok(texts.some((t) => /POST http:\/\/127\.0\.0\.1:8765\/api\/generate.* → 500 Internal Server Error/.test(t) && !/abc123/.test(t)))
    assert.ok(texts.some((t) => /api\/models failed: net::ERR_CONNECTION_REFUSED/.test(t)))
  })

  it('refuses a command that would run script in the page', async () => {
    const { target, window } = setUp()
    for (const method of ['Runtime.evaluate', 'Runtime.callFunctionOn', 'Page.navigate', 'Debugger.enable']) {
      await assert.rejects(target.handle({ op: 'cdp', window: window.id, method }), /is not a command an agent may send/)
    }
    assert.deepEqual(window.webContents.debugger.sent.map((s) => s.method), ['Network.enable'])
  })

  it('writes the report beside the branch log, with the description masked', async () => {
    const { target, window, journal } = setUp()
    journal.add('error', 'Console error: failed to load mesh')
    const path = (await target.handle({
      op: 'report',
      window: window.id,
      description: 'Import fails for C:\\Users\\Jerome\\chair.glb',
      screenshot: true
    })) as string
    assert.equal(join(path, '..'), join(dir, 'logs', 'reports'))
    assert.match(path, /bug-report-modly-dev-\d{8}-\d{6}\.html$/)
    assert.ok(existsSync(path))
    const html = readFileSync(path, 'utf-8')
    assert.match(html, /Import fails for/)
    assert.match(html, /<img src="data:image\/png;base64,/)
    assert.doesNotMatch(html, /Jerome/)
  })

  it('refuses an unknown request', async () => {
    await assert.rejects(setUp().target.handle({ op: 'eval' } as never), /Unknown request: eval/)
  })
})
