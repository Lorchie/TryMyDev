import { existsSync } from 'fs'
import { readdir, readFile, rename, rm, writeFile } from 'fs/promises'
import { join } from 'path'

/**
 * `BROWSER=none` stops Vite and Create React App opening the tester's browser, but Python's `webbrowser`
 * takes it for a program named `none`, fails to run it and opens the default browser (NiceGUI's `ui.run`).
 * Each venv gets a `.pth` that, under `BROWSER=none`, patches `webbrowser` when something imports it:
 * importing it at every start would cost 170 ms to every Python process.
 */

const MODULE = '_trymydev_no_browser'

export const NO_BROWSER_MODULE = `"""TryMyDev: under BROWSER=none a branch never opens the tester's browser."""
import os
import sys


def _patch(module):
    def open(url, new=0, autoraise=True):
        print("[trymydev] browser not opened: " + str(url), file=sys.stderr)
        return True

    class _Nothing(module.BaseBrowser):
        def open(self, url, new=0, autoraise=True):
            return open(url, new, autoraise)

    module.open = open
    module.get = lambda using=None: _Nothing("none")


class _Finder:
    def find_spec(self, name, path=None, target=None):
        if name != "webbrowser":
            return None
        sys.meta_path.remove(self)
        import importlib.util

        spec = importlib.util.find_spec(name)
        if spec is None or spec.loader is None:
            return spec
        run = spec.loader.exec_module

        def exec_module(module):
            run(module)
            _patch(module)

        spec.loader.exec_module = exec_module
        return spec


if os.environ.get("BROWSER") == "none" and "webbrowser" not in sys.modules:
    sys.meta_path.insert(0, _Finder())
`

/**
 * The same for Node, loaded into every Node process of a branch through `NODE_OPTIONS=--require`: `open` and `opn`
 * (browser-sync, live-server, `http-server -o`, webpack-dev-server, Angular) ignore `BROWSER`. Under `BROWSER=none`,
 * starting a browser — `cmd /c start`, PowerShell's `Start` (also `-EncodedCommand`), `explorer`, `xdg-open`, `open`
 * with an http(s) address — runs an empty Node process instead: the library gets a real process that exits 0.
 */
export const NODE_HOOK = `'use strict'
// TryMyDev: under BROWSER=none a branch never opens the tester's browser.
const cp = require('child_process')
const OPENERS = new Set(['cmd', 'powershell', 'pwsh', 'explorer', 'xdg-open', 'open', 'wslview', 'start'])
const SHELLS = new Set(['cmd', 'powershell', 'pwsh'])
const nameOf = (file) => String(file).trim().replace(/^"|"$/g, '').split(/[\\\\/]/).pop().toLowerCase().replace(/\\.(exe|cmd|bat)$/, '')
function encoded(args) {
  const at = args.findIndex((arg) => /^-(e|ec|enc|encodedcommand)$/i.test(arg))
  return at === -1 || !args[at + 1] ? '' : Buffer.from(args[at + 1], 'base64').toString('utf16le')
}
const URL_AT = /^["'\`]*(https?:\\/\\/[^\\s"'\`]+)/i
// cmd: what follows /c is only \`start\`, its title and switches, and the address — the shape opn uses. npm and yarn run
// every script as \`cmd /d /s /c "<script>"\`: a script merely naming \`npm start\` and an address is not a browser.
const CMD_START = /^start((\\s+"[^"]*")|(\\s+\\/\\w+))*\\s+"?(https?:\\/\\/[^\\s"]+)"?\\s*$/i
// PowerShell: a statement \`Start\` or \`Start-Process\` whose first argument is the address — what open sends encoded.
const PS_START = /(?:^|[;\\n])\\s*start(?:-process)?\\s+["'\`]*(https?:\\/\\/[^\\s"'\`]+)/i
function afterFlag(list, flag) {
  const at = list.findIndex((arg) => flag.test(arg))
  return at === -1 ? '' : list.slice(at + 1).join(' ')
}
function browserUrl(file, args) {
  const name = nameOf(file)
  if (!OPENERS.has(name)) return undefined
  const list = Array.isArray(args) ? args.map(String) : []
  if (name === 'cmd') {
    const line = afterFlag(list, /^\\/[ck]$/i).trim().replace(/^"(.*)"$/s, '$1')
    const found = line.match(CMD_START)
    return found ? found[4] : undefined
  }
  if (SHELLS.has(name)) {
    for (const text of [afterFlag(list, /^-(c|command)$/i), encoded(list)]) {
      const found = text.match(PS_START)
      if (found) return found[1]
    }
    return undefined
  }
  for (const arg of list) {
    const found = arg.match(URL_AT)
    if (found) return found[1]
  }
  return undefined
}
/** A command line: its first word and the rest. */
const commandUrl = (line) => {
  const words = String(line).trim().split(/\\s+/)
  return browserUrl(words[0], words.slice(1))
}
module.exports = { browserUrl, commandUrl }

if (process.env.BROWSER === 'none') {
  const empty = [process.execPath, ['-e', '']]
  const quiet = () => ({ stdio: 'ignore', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
  const said = (url) => process.stderr.write('[trymydev] browser not opened: ' + url + '\\n')
  const callbackOf = (rest) => rest.find((arg) => typeof arg === 'function')
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
    const original = cp[name]
    cp[name] = function (file, args, ...rest) {
      const url = browserUrl(file, args)
      if (!url) return original.call(this, file, args, ...rest)
      said(url)
      const callback = callbackOf([args, ...rest])
      return callback ? original.call(this, ...empty, quiet(), callback) : original.call(this, ...empty, quiet())
    }
  }
  for (const name of ['exec', 'execSync']) {
    const original = cp[name]
    const instead = name === 'exec' ? 'execFile' : 'execFileSync'
    cp[name] = function (line, ...rest) {
      const url = commandUrl(line)
      if (!url) return original.call(this, line, ...rest)
      said(url)
      const callback = callbackOf(rest)
      return callback ? cp[instead](...empty, quiet(), callback) : cp[instead](...empty, quiet())
    }
  }
  const m = require('module')
  if (typeof m.syncBuiltinESMExports === 'function') m.syncBuiltinESMExports()
}
`

/** Written beside a Node runtime's shims; `buildEnv` loads it when it is there. */
export const NODE_HOOK_FILE = 'no-browser.cjs'

export async function writeNodeHook(dir: string): Promise<void> {
  await writeIfChanged(join(dir, NODE_HOOK_FILE), NODE_HOOK)
}

async function sitePackages(venv: string): Promise<string | undefined> {
  if (process.platform === 'win32') return join(venv, 'Lib', 'site-packages')
  const lib = join(venv, 'lib')
  const python = (await readdir(lib).catch(() => [])).find((name) => name.startsWith('python'))
  return python ? join(lib, python, 'site-packages') : undefined
}

/** Through a temporary file: a process starting meanwhile never reads half a hook. */
async function writeIfChanged(path: string, text: string): Promise<void> {
  if ((await readFile(path, 'utf-8').catch(() => undefined)) === text) return
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, text)
  await rename(temporary, path).catch(async (err) => {
    await rm(temporary, { force: true })
    throw err
  })
}

/** Places the hook in a venv, or brings it up to date. */
export async function ensureNoBrowser(venv: string): Promise<void> {
  const site = await sitePackages(venv)
  if (!site || !existsSync(site)) return
  await writeIfChanged(join(site, `${MODULE}.py`), NO_BROWSER_MODULE)
  await writeIfChanged(join(site, `${MODULE}.pth`), `import ${MODULE}\n`)
}
