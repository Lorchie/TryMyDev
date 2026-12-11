import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { withRequire } from '../proc'
import { ensureNoBrowser, NO_BROWSER_MODULE, NODE_HOOK_FILE, writeNodeHook } from './no-browser'

const execFileAsync = promisify(execFile)

const site = (venv: string): string =>
  process.platform === 'win32' ? join(venv, 'Lib', 'site-packages') : join(venv, 'lib', 'python3.12', 'site-packages')

test('places the hook in a venv and brings an old one up to date', async (t) => {
  const venv = await mkdtemp(join(tmpdir(), 'tmd-nobrowser-'))
  t.after(() => rm(venv, { recursive: true, force: true }))
  await mkdir(site(venv), { recursive: true })
  await writeFile(join(site(venv), '_trymydev_no_browser.py'), 'old')
  await ensureNoBrowser(venv)
  assert.equal(await readFile(join(site(venv), '_trymydev_no_browser.pth'), 'utf-8'), 'import _trymydev_no_browser\n')
  assert.equal(await readFile(join(site(venv), '_trymydev_no_browser.py'), 'utf-8'), NO_BROWSER_MODULE)
})

test('a folder that is not a venv is left alone', async (t) => {
  const venv = await mkdtemp(join(tmpdir(), 'tmd-nobrowser-'))
  t.after(() => rm(venv, { recursive: true, force: true }))
  await ensureNoBrowser(venv)
  await assert.rejects(readFile(join(site(venv), '_trymydev_no_browser.pth')))
})

async function nodeHook(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tmd-nodehook-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeNodeHook(dir)
  return join(dir, NODE_HOOK_FILE)
}

const encode = (script: string): string => Buffer.from(script, 'utf16le').toString('base64')

test('the Node hook knows what starts a browser', async (t) => {
  const { browserUrl, commandUrl } = createRequire(import.meta.url)(await nodeHook(t))
  const url = 'http://localhost:3000/'
  assert.equal(browserUrl('cmd', ['/c', 'start', '""', '/b', url]), url)
  assert.equal(browserUrl('C:\\Windows\\System32\\cmd.exe', ['/s', '/c', `start "" "${url}"`]), url)
  assert.equal(browserUrl('powershell.exe', ['-NoProfile', '-EncodedCommand', encode(`Start "${url}"`)]), url)
  assert.equal(browserUrl('powershell', ['-Command', `Start-Process '${url}'`]), url)
  assert.equal(browserUrl('/usr/bin/xdg-open', [url]), url)
  assert.equal(browserUrl('open', [url]), url)
  assert.equal(commandUrl(`start "" "${url}"`), url)
  // Left alone: a shell not starting anything, a program that is no opener, an opener with no address.
  assert.equal(browserUrl('cmd', ['/c', 'echo', url]), undefined)
  assert.equal(browserUrl('node', ['server.js', url]), undefined)
  assert.equal(browserUrl('explorer', ['C:\\Users']), undefined)
  assert.equal(browserUrl('powershell', ['-Command', 'Get-StartApps']), undefined)
  assert.equal(commandUrl('npm run start'), undefined)
  // npm and yarn run every script through cmd: naming `npm start` and an address is a script, not a browser.
  assert.equal(browserUrl('cmd.exe', ['/d', '/s', '/c', `"concurrently \"npm start\" \"wait-on ${url} && electron .\""`]), undefined)
  assert.equal(browserUrl('cmd.exe', ['/d', '/s', '/c', `"start-server-and-test start ${url} test"`]), undefined)
  assert.equal(browserUrl('cmd.exe', ['/d', '/s', '/c', `"start ${url} && node server.js"`]), undefined)
  assert.equal(browserUrl('powershell', ['-Command', `npm start; npx wait-on ${url}`]), undefined)
  assert.equal(browserUrl('powershell.exe', ['-EncodedCommand', encode(`$ProgressPreference = 'SilentlyContinue'; Start "${url}"`)]), url)
})

test('under BROWSER=none an opener runs an empty process instead', async (t) => {
  const hook = await nodeHook(t)
  const script = `
    const cp = require('child_process')
    const child = cp.spawn('xdg-open', ['http://127.0.0.1:9/'])
    child.on('exit', (code) => console.log(JSON.stringify({ file: child.spawnfile, code })))
  `
  const run = (browser?: string) =>
    execFileAsync(process.execPath, ['--require', hook, '-e', script], {
      env: { ...process.env, BROWSER: browser }
    })
  const { stdout, stderr } = await run('none')
  assert.deepEqual(JSON.parse(stdout), { file: process.execPath, code: 0 })
  assert.match(stderr, /\[trymydev\] browser not opened: http:\/\/127\.0\.0\.1:9\//)
  // Without BROWSER=none nothing changes: xdg-open is looked for (and absent on Windows).
  const plain = await run('').catch((err) => err)
  assert.doesNotMatch(String(plain.stderr ?? ''), /browser not opened/)
})

test('NODE_OPTIONS keeps what the project asks for', () => {
  assert.equal(withRequire(undefined, 'C:\\a b\\h.cjs'), '--require "C:/a b/h.cjs"')
  assert.equal(withRequire('--openssl-legacy-provider ', '/h.cjs'), '--openssl-legacy-provider --require "/h.cjs"')
})
