/** Python projects: what to install, which interpreter, and how such a project starts. */
import { existsSync } from 'fs'
import { join, posix } from 'path'
import { cudaIndex } from '../machine'
import { PYTHON_DEFAULT } from '../runtimes/python'
import type { StartSpec, Step } from '../types'
import { INSIDE, listDir, readText } from './files'

interface PythonProject {
  install: Step[]
  /** Files whose hash decides when the environment is rebuilt. */
  keys: string[]
}

export const PYTHON_ENTRIES = ['main.py', 'app.py', 'server.py', 'webui.py']
/** Where a Python project lists what it needs, the usual places first. */
const REQUIREMENT_FILES = ['requirements.txt', 'api/requirements.txt', 'pyproject.toml']

/** In a `requirements/` folder, what a developer installs, then what every machine does. */
const FOLDER_REQUIREMENTS = ['local', 'development', 'dev', 'base', 'common', 'requirements'].map((name) => `requirements/${name}.txt`)
const FOR_DEVELOPERS = 3

/** The files a requirement file includes (`-r base.txt`), itself first: a change in any of them changes the environment. */
function withIncludes(checkout: string, file: string): string[] {
  const files = [file]
  for (let i = 0; i < files.length && files.length < 20; i++) {
    for (const [, name] of (readText(checkout, files[i]) ?? '').matchAll(/^[ \t]*(?:-r|--requirement)[ \t]+([\w./-]+)/gm)) {
      const path = posix.join(posix.dirname(files[i]), name)
      if (INSIDE.test(path) && !files.includes(path) && existsSync(join(checkout, path))) files.push(path)
    }
  }
  return files
}

/**
 * The file listing what the project needs. A root file that only includes the production one (bakerydemo, Heroku's
 * layout) asks for servers and databases nobody has here, uwsgi even fails on Windows: the developers' file instead.
 * A pyproject.toml without dependencies only configures tools: the `requirements/` folder beside it says more.
 */
function requirementFile(checkout: string): string | undefined {
  const inFolder = FOLDER_REQUIREMENTS.filter((f) => existsSync(join(checkout, f)))
  const usual = REQUIREMENT_FILES.find((f) => existsSync(join(checkout, f)))
  if (usual === 'requirements.txt') {
    const lines = (readText(checkout, usual) ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))
    const production = lines.length > 0 && lines.every((line) => /^-r\s+[\w./-]*prod(?:uction)?\.txt$/.test(line))
    return (production && inFolder.find((f) => FOLDER_REQUIREMENTS.indexOf(f) < FOR_DEVELOPERS)) || usual
  }
  if (usual === 'pyproject.toml' && inFolder.length > 0) {
    const lists = /^[ \t]*dependencies[ \t]*=|^\[tool\.poetry\.dependencies\]/m.test(readText(checkout, usual) ?? '')
    return lists ? usual : inFolder[0]
  }
  return usual ?? inFolder[0]
}

const TORCH_PACKAGES = ['torch', 'torchvision', 'torchaudio']

/** Where a uv lockfile's versions are exported for pip, inside the checkout. */
export const LOCKED_REQUIREMENTS = '.trymydev-locked.txt'

/** Folders holding a `__main__.py` that is not the application. */
export const NOT_APPS = /^(?:tests?|docs?|scripts?|examples?|benchmarks?|tools)$/i

/** Packages run as `python -m <name>` (glances, ArchiveBox, pyLoad): a `__main__.py` at the root or under `src/`. */
export function pythonPackages(checkout: string): StartSpec[] {
  const starts: StartSpec[] = []
  for (const dir of ['', 'src']) {
    const names = listDir(checkout, dir).filter((e) => e.isDirectory()).map((e) => e.name)
    for (const name of names.filter((n) => /^[A-Za-z_]\w*$/.test(n) && !NOT_APPS.test(n) && existsSync(join(checkout, dir, n, '__main__.py')))) {
      starts.push({ mode: 'web', run: `python -m ${name}`, ...(dir ? { cwd: dir } : {}) })
    }
  }
  return starts
}

/**
 * The Python the project names in `.python-version` (pyenv, uv): "3.11" or "3.11.4". Else the line pyproject's
 * `requires-python` asks for when the default is outside it (ArchiveBox: `>=3.13`, given 3.12). Anything else is
 * left to the default.
 */
export function pythonVersion(checkout: string): string | undefined {
  const named = readText(checkout, '.python-version')?.split(/\r?\n/)[0].trim().match(/^\d+\.\d+(\.\d+)?$/)?.[0]
  if (named) return named
  const range = readText(checkout, 'pyproject.toml')?.match(/^[ \t]*requires-python[ \t]*=[ \t]*["']([^"'\n]{1,100})["']/m)?.[1]
  return range ? pythonLine(range) : undefined
}

/** A `3.x` line meeting a PEP 440 range the default does not: its lower bound, else the line under its cap. */
export function pythonLine(range: string, fallback = PYTHON_DEFAULT): string | undefined {
  const base = Number(fallback.split('.')[1])
  let low = 0
  let high = Infinity
  for (const clause of range.split(',')) {
    const m = clause.trim().match(/^(>=|>|~=|==|<=|<)\s*3\.(\d+)(?:\.(\d+|\*))?$/)
    if (!m) continue
    const [, op, minor, patch] = m
    const n = Number(minor)
    if (op === '>=' || op === '~=') low = Math.max(low, n)
    else if (op === '>') low = Math.max(low, patch === undefined ? n + 1 : n)
    else if (op === '==') [low, high] = [Math.max(low, n), Math.min(high, n)]
    else if (op === '<=') high = Math.min(high, n)
    else high = Math.min(high, patch === undefined || Number(patch) === 0 ? n - 1 : n)
  }
  if (low > high || (base >= low && base <= high)) return undefined
  return `3.${base < low ? low : high}`
}

/**
 * Requirement files first, then pyproject.toml, which uv reads the same way; then those the README
 * installs besides (HivisionIDPhotos: gradio only in requirements-app.txt), in one pip call so they
 * resolve together.
 */
export function pythonProject(checkout: string, named: string[] = []): PythonProject | undefined {
  const usual = requirementFile(checkout)
  const files = [...new Set([...(usual ? [usual] : []), ...named])]
  // Only a setup.py (TerraCraft): pip installs the project and what it requires.
  if (files.length === 0 && existsSync(join(checkout, 'setup.py'))) return { install: [{ run: 'pip install .' }], keys: ['setup.py'] }
  if (files.length === 0) return undefined

  const torch = TORCH_PACKAGES.filter((name) =>
    files.some((file) => {
      const text = readText(checkout, file) ?? ''
      return file === 'pyproject.toml'
        ? new RegExp(`["']${name}(?![\\w-])`).test(text)
        : new RegExp(`^[ \\t]*${name}(?![\\w-])`, 'm').test(text)
    })
  )

  const install: Step[] = []
  if (torch.length > 0) {
    // On Windows PyPI only carries CPU builds of torch: take the GPU build where there is one, from
    // that index alone — compared with PyPI, a CPU build published there first wins.
    install.push({
      run: `pip install ${torch.join(' ')} --index-url ${cudaIndex()}`,
      when: { gpu: 'nvidia' }
    })
  }
  const pyproject = files.includes('pyproject.toml') ? (readText(checkout, 'pyproject.toml') ?? '') : ''
  const declared = /^\[project\]/m.test(pyproject)
  // Poetry before 2 lists dependencies under [tool.poetry] alone: `-r pyproject.toml` read none of them. Installing
  // the project makes its build backend read them.
  const poetryOnly = !declared && /^\[tool\.poetry\.dependencies\]/m.test(pyproject) && /^\[build-system\]/m.test(pyproject)
  // A uv lockfile holds the versions its developers run: exported and installed as they are, not resolved anew to
  // the newest. Not with torch, whose GPU build comes from its own index first.
  const locked = declared && torch.length === 0 && existsSync(join(checkout, 'uv.lock'))
  const others = files.filter((file) => file !== 'pyproject.toml' || (!poetryOnly && !locked))
  if (locked) install.push({ run: `uv export --frozen --no-emit-project --no-hashes --output-file ${LOCKED_REQUIREMENTS}` })
  const sources = [...(locked ? [LOCKED_REQUIREMENTS] : []), ...others]
  if (sources.length > 0) install.push({ run: `pip install ${sources.map((file) => `-r ${file}`).join(' ')}` })
  if (poetryOnly || readsOwnMetadata(checkout)) install.push({ run: 'pip install -e .' })

  return { install, keys: [...new Set(files.flatMap((file) => withIncludes(checkout, file))), ...(existsSync(join(checkout, 'uv.lock')) ? ['uv.lock'] : [])] }
}

/** Dependency groups and extras named after an application, not after a developer's tools or one provider. */
const APP_GROUP = /^(?:web|webui|website|app|server|gui|ui|demo)$/i

/**
 * What pyproject.toml declares for its application apart from the package's own dependencies (nicegui's `website`
 * group, a `web` extra): one more install, for when the application does not start without it. The extras are read
 * from pyproject.toml, not from an editable install, which would tie a shared environment to one branch's folder.
 */
export function declaredForApp(checkout: string): Step | undefined {
  const names = { extra: [] as string[], group: [] as string[] }
  let kind: keyof typeof names | undefined
  for (const line of (readText(checkout, 'pyproject.toml') ?? '').split(/\r?\n/)) {
    if (line.startsWith('[')) kind = /^\[dependency-groups\]/.test(line) ? 'group' : /^\[project\.optional-dependencies\]/.test(line) ? 'extra' : undefined
    const name = kind && line.match(/^([\w-]{1,40})[ \t]*=[ \t]*\[/)?.[1]
    if (kind && name && APP_GROUP.test(name)) names[kind].push(name)
  }
  const args = [
    ...(names.extra.length > 0 ? ['-r pyproject.toml', ...names.extra.map((name) => `--extra ${name}`)] : []),
    ...names.group.map((name) => `--group ${name}`)
  ]
  return args.length > 0 ? { run: `pip install ${args.join(' ')}` } : undefined
}

const NOT_SCANNED = new Set(['node_modules', '.git', '.venv', 'venv', 'tests', 'test', 'docs', 'examples', 'build', 'dist', '__pycache__'])

/** How far the search for a package reading its own metadata goes: a stranger's tree, read before approval. */
const METADATA_DEPTH = 3
const METADATA_ENTRIES = 3000

/**
 * A package whose code asks for its own installed metadata (`importlib.metadata.version('nicegui')`, mkdocs-material's
 * `version("mkdocs-material")`) fails from its sources alone: no metadata, no entry points (mkdocs found no `material`
 * theme). Such a project is installed itself, editable, after what it requires.
 */
function readsOwnMetadata(checkout: string): boolean {
  const pyproject = readText(checkout, 'pyproject.toml') ?? ''
  if (!/^\[build-system\]/m.test(pyproject)) return false
  const name = pyproject.match(/^\[project\][^[]*?^name\s*=\s*["']([^"']+)["']/ms)?.[1]
  if (!name) return false
  const spelled = name.split(/[-_.]+/).map((part) => part.replace(/\W/g, '')).join('[-_.]')
  // Through a helper too: Radicale's `utils.package_version("radicale")`.
  const own = new RegExp(`(?:\\b|_)(?:version|distribution|metadata|get_distribution|require)\\(\\s*["']${spelled}["']`, 'i')
  let budget = METADATA_ENTRIES
  const scan = (dir: string, depth: number): boolean => {
    for (const entry of listDir(checkout, dir)) {
      if (budget-- <= 0) return false
      const path = dir ? `${dir}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (depth < METADATA_DEPTH && !NOT_SCANNED.has(entry.name) && !entry.name.startsWith('.') && scan(path, depth + 1)) return true
      } else if (entry.isFile() && entry.name.endsWith('.py') && own.test(readText(checkout, path) ?? '')) {
        return true
      }
    }
    return false
  }
  return scan('', 0)
}

/** What a Python project depends on, as written in its requirement files, pyproject.toml and setup.py. */
export function pythonDeps(checkout: string, named: string[] = []): string {
  return [...REQUIREMENT_FILES, 'setup.py', 'Pipfile', ...named].map((f) => readText(checkout, f) ?? '').join('\n')
}

export const dependsOn = (deps: string, name: string): boolean => new RegExp(`(?:^|["'\\s])${name}(?![\\w-])`, 'im').test(deps)

/** Top-level scripts that build, test or configure the project, never the application (pyLoad's `setup.py`). */
export const NOT_RUN = /^(?:setup|conftest|noxfile|fabfile|tasks|dodo)\.py$/i

const WINDOW_TOOLKITS = ['pygame', 'pygame-ce', 'pyglet', 'arcade', 'ursina', 'panda3d', 'kivy', 'pyqt5', 'pyqt6', 'pyside2', 'pyside6', 'wxpython', 'customtkinter', 'dearpygui', 'pysimplegui']

const WEB_SERVERS = ['flask', 'django', 'fastapi', 'uvicorn', 'aiohttp', 'tornado', 'streamlit', 'gradio', 'nicegui', 'dash', 'bottle', 'sanic']

/** A project drawing its own window and serving nothing: a game, a Qt or Tk application. */
export function opensWindow(deps: string): boolean {
  return WINDOW_TOOLKITS.some((name) => dependsOn(deps, name)) && !WEB_SERVERS.some((name) => dependsOn(deps, name))
}

/** A Streamlit application: `streamlit run` serves it, `python app.py` only prints a warning. */
export function streamlitStarts(checkout: string, deps: string): StartSpec[] {
  if (!dependsOn(deps, 'streamlit')) return []
  const usual = ['streamlit_app.py', 'app.py', 'main.py', 'Home.py', 'Hello.py', 'dashboard.py']
  const files = ['', 'app', 'src']
    .flatMap((dir) =>
      listDir(checkout, dir)
        .filter((e) => e.isFile() && e.name.endsWith('.py'))
        .map((e) => (dir ? `${dir}/${e.name}` : e.name))
    )
    // A name with a space would split into options on the command line (`x.py --server.address 0.0.0.0 y.py`).
    .filter((f) => INSIDE.test(f) && /^[ \t]*(?:import streamlit|from streamlit\b)/m.test(readText(checkout, f) ?? ''))
    .sort((a, b) => {
      const at = (f: string): number => (usual.indexOf(f.split('/').pop()!) + usual.length + 1) % (usual.length + 1)
      return at(a) - at(b) || a.split('/').length - b.split('/').length
    })
  return files.slice(0, 2).map((file) => ({
    mode: 'web',
    run: `python -m streamlit run ${file} --server.port {port} --server.headless true --browser.gatherUsageStats false`,
    port: 8501
  }))
}

/**
 * The module `flask run` serves: `.flaskenv`'s FLASK_APP (Tamari), else a top-level script making the application
 * (flasky.py's `create_app`), else a package making it in its `__init__.py` (Flask's own tutorial, cinemaempoa). Passed as FLASK_APP: Flask before 2.2 has no `--app`.
 */
export function flaskApp(checkout: string, deps: string): string | undefined {
  if (!dependsOn(deps, 'flask')) return undefined
  const named = (readText(checkout, '.flaskenv') ?? '').match(/^[ \t]*FLASK_APP[ \t]*=[ \t]*["']?([\w./:-]+)/m)?.[1]
  if (named) return named
  const files = listDir(checkout)
    .filter((e) => e.isFile() && e.name.endsWith('.py') && !NOT_RUN.test(e.name))
    .map((e) => e.name)
  const usual = ['wsgi.py', 'app.py', 'application.py', 'run.py']
  const makes = (file: string): boolean => /\bFlask\(|\bcreate_app\(/.test(readText(checkout, file) ?? '')
  return (
    [...usual.filter((f) => files.includes(f)), ...files.filter((f) => !usual.includes(f))].find(makes) ??
    listDir(checkout)
      .filter((e) => e.isDirectory() && /^[A-Za-z_]\w*$/.test(e.name) && !NOT_APPS.test(e.name))
      .map((e) => e.name)
      .find((name) => makes(`${name}/__init__.py`))
  )
}

/** Where a FastAPI or Starlette application is usually made: file, module, folder to run from. */
const ASGI_FILES: [string, string, string?][] = [
  ['main.py', 'main'],
  ['app.py', 'app'],
  ['server.py', 'server'],
  ['api.py', 'api'],
  ['asgi.py', 'asgi'],
  ['app/main.py', 'app.main'],
  ['src/main.py', 'main', 'src'],
  ['src/app/main.py', 'app.main', 'src']
]

/**
 * A FastAPI or Starlette application is served by uvicorn: its `main.py` often makes the app and runs nothing,
 * exiting 0 at once. Tried before the plain script; without uvicorn installed it fails and the script is next.
 */
export function asgiStarts(checkout: string, deps: string): StartSpec[] {
  if (!dependsOn(deps, 'fastapi') && !dependsOn(deps, 'starlette')) return []
  for (const [file, module, cwd] of ASGI_FILES) {
    const name = (readText(checkout, file) ?? '').match(/^(\w+)\s*(?::\s*[\w.]+\s*)?=\s*(?:fastapi\.|starlette\.applications\.)?(?:FastAPI|Starlette)\(/m)?.[1]
    if (name) return [{ mode: 'web', run: `python -m uvicorn ${module}:${name} --host 127.0.0.1 --port {port}`, port: 8000, ...(cwd ? { cwd } : {}) }]
  }
  return []
}

/** pyproject's `[project.scripts]` (mitmproxy's `mitmweb`): those that serve a page, run from their module. */
export function projectScripts(checkout: string): StartSpec[] {
  const text = readText(checkout, 'pyproject.toml') ?? ''
  const section = text.match(/^\[(?:project\.scripts|tool\.poetry\.scripts)\]\s*$([\s\S]*?)(?=^\[|$(?![\s\S]))/m)?.[1] ?? ''
  return [...section.matchAll(/^[ \t]*["']?([\w.-]+)["']?[ \t]*=[ \t]*["']([\w.]+):([\w.]+)["']/gm)]
    .filter(([, name]) => /(?:^|[-_])(?:web|server|serve|gui|ui|app|desktop)(?:[-_]|$)|web$/i.test(name))
    .map(([, , module, fn]): StartSpec => {
      const top = module.split('.')[0]
      const cwd = !existsSync(join(checkout, top)) && existsSync(join(checkout, 'src', top)) ? 'src' : undefined
      return { mode: 'web', run: `python -c "import sys; from ${module} import ${fn.split('.')[0]}; sys.exit(${fn}())"`, ...(cwd ? { cwd } : {}) }
    })
    .slice(0, 2)
}
