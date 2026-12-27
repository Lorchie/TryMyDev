import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { satisfies } from './runtimes/node'
import { detectManifest } from './detect'
import { pythonLine } from './detect/python'
import { readmeHints } from './detect/readme'
import { readPackage } from './detect/files'
import { gypPython } from './detect/node-version'
import { cudaIndex } from './machine'
import { validate } from './manifest'
import { cleanup, tempDir } from './testing'

const dirs: string[] = []
after(() => cleanup(...dirs))

function project(files: Record<string, unknown>): string {
  const dir = tempDir()
  dirs.push(dir)
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(name)), { recursive: true })
    writeFileSync(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  return dir
}

const lock = { 'package-lock.json': '{}' }
const CUDA = cudaIndex()

describe('detectManifest — npm', () => {
  it('builds an Electron application with npm, letting install scripts run', () => {
    const m = detectManifest(
      project({
        ...lock,
        'package.json': { name: 'desk', scripts: { build: 'vite build' }, devDependencies: { electron: '^42.0.0' } }
      }),
      'o/r'
    )
    assert.deepEqual(m.install, [{ run: 'npm install --dangerously-allow-all-scripts' }])
    assert.deepEqual(m.build, [{ run: 'npm run build' }])
    assert.deepEqual(m.start, { mode: 'electron' })
    assert.equal(m.name, 'desk')
    assert.equal(m.source, 'detected')
  })

  it("falls back to the project's own scripts, then to every start without the build", () => {
    const m = detectManifest(
      project({
        ...lock,
        'package.json': { scripts: { build: 'vite build', start: 'electron .', dev: 'vite' }, devDependencies: { electron: '^42.0.0' } }
      }),
      'o/r'
    )
    const build = [{ run: 'npm run build' }]
    assert.deepEqual(m.fallbacks, [
      { build, start: { mode: 'command', run: 'npm start' } },
      { build, start: { mode: 'command', run: 'npm run dev' } },
      { start: { mode: 'electron' } },
      { start: { mode: 'command', run: 'npm start' } },
      { start: { mode: 'command', run: 'npm run dev' } }
    ])
    validate(JSON.stringify(m), 'detected')
  })

  it('has no fallback when there is one start and nothing to build', () => {
    const m = detectManifest(project({ ...lock, 'package.json': { scripts: { dev: 'vite' } } }), 'o/r')
    assert.equal(m.fallbacks, undefined)
  })

  it('tries every Python entry, then the script meant to be run', () => {
    const m = detectManifest(
      project({ 'requirements.txt': 'flask\n', 'main.py': 'print(1)', 'app.py': "if __name__ == '__main__': run()" }),
      'o/r'
    )
    assert.deepEqual(m.start, { mode: 'web', run: 'python main.py' })
    assert.deepEqual(m.fallbacks, [{ start: { mode: 'web', run: 'python app.py' } }])
  })

  it('installs a project of its own the scripts step into, as its README asks by hand (deskreen)', () => {
    const scripts = {
      build: 'npm run typecheck && cd src/client-viewer && npm run build',
      web: 'npm --prefix web run dev',
      lib: 'cd packages/lib && npm test',
      away: 'cd ../elsewhere && npm i'
    }
    const dir = project({
      ...lock,
      'package.json': { scripts, devDependencies: { electron: '^42.0.0' } },
      'src/client-viewer/package.json': { name: 'viewer' },
      'src/client-viewer/package-lock.json': '{}',
      'web/package.json': { name: 'web', packageManager: 'pnpm@10.0.0' },
      'web/pnpm-lock.yaml': '',
      'packages/lib/package.json': { name: 'lib' }
    })
    const m = detectManifest(dir, 'o/r')
    assert.deepEqual(m.install, [
      { run: 'npm install --dangerously-allow-all-scripts' },
      { run: 'npm install --dangerously-allow-all-scripts', cwd: 'src/client-viewer' },
      { run: 'pnpm install --config.dangerously-allow-all-builds=true', cwd: 'web' }
    ], 'a workspace member without its own lockfile is installed with the root')
    assert.deepEqual(m.cacheKeys?.node, ['package-lock.json', 'src/client-viewer/package-lock.json', 'web/pnpm-lock.yaml'])
    assert.doesNotThrow(() => validate(JSON.stringify(m), 'detected'))
  })

  it("keeps a pnpm workspace's build list for a project its scripts install, and never installs CI tooling (n8n)", () => {
    const dir = project({
      'pnpm-lock.yaml': '',
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\nallowBuilds:\n  libpq: false\n',
      'package.json': {
        packageManager: 'pnpm@12.4.2',
        scripts: { 'install-workflow-scripts': 'pnpm install --dir .github/scripts', tools: 'pnpm --dir tools run x', dev: 'x' }
      },
      '.github/scripts/package.json': { name: 'ci' },
      '.github/scripts/pnpm-lock.yaml': '',
      'tools/package.json': { name: 'tools' },
      'tools/pnpm-lock.yaml': ''
    })
    assert.deepEqual(detectManifest(dir, 'o/r').install, [{ run: 'pnpm install' }, { run: 'pnpm install', cwd: 'tools' }])
  })

  it("runs a website's desktop shell through its own script when the build only builds the site (next-ai-draw-io)", () => {
    const detect = (scripts: Record<string, string>): { build?: unknown; start: unknown } =>
      detectManifest(project({ ...lock, 'package.json': { main: 'dist-electron/main/index.js', scripts, devDependencies: { electron: '^39.0.0' } } }), 'o/r')
    const site = { dev: 'next dev', build: 'next build', 'electron:dev': 'node scripts/electron-dev.mjs', 'electron:build': 'npm run build && esbuild' }
    assert.deepEqual(detect(site).start, { mode: 'command', run: 'npm run electron:dev' })
    assert.deepEqual(detect(site).build, [])
    const reached = { build: 'tsc && npm run build:electron', 'build:electron': 'vite build', 'electron:dev': 'vite' }
    assert.deepEqual(detect({ ...reached, prebuild: 'npm run electron:dev' }).start, { mode: 'electron' }, 'reached from build, through prebuild')
    assert.deepEqual(detect({ build: 'tsc', 'electron:smoke': 'electron .' }).start, { mode: 'electron' })
    const eagle = { 'start:electron': 'electron-vite dev', 'build:win': 'electron-vite build && electron-builder --win' }
    assert.deepEqual(detect(eagle).start, { mode: 'command', run: 'npm run start:electron' }, 'eagle-animation')
  })

  it("starts a monorepo's desktop package through the root script naming it, rather than its tests (Trilium)", () => {
    const start = (scripts: Record<string, string>): unknown =>
      detectManifest(project({ 'pnpm-lock.yaml': '', 'package.json': { packageManager: 'pnpm@10.0.0', scripts } }), 'o/r').start
    assert.deepEqual(start({ 'server:start': 'x', 'desktop:start': 'pnpm run --filter desktop dev', 'electron:start': 'pnpm desktop:start' }), {
      mode: 'command',
      run: 'pnpm run desktop:start'
    })
    assert.deepEqual(start({ dev: 'vite', 'electron:start': 'x' }), { mode: 'web', run: 'pnpm run dev' }, 'a dev server at the root comes first')
    assert.throws(() => start({ 'electron:build': 'x', test: 'vitest' }), /names no script that starts/, 'never its tests')
  })

  it('takes the Python a project names in .python-version, and nothing it cannot read', () => {
    const python = (version: string | undefined): unknown =>
      detectManifest(project({ 'requirements.txt': 'flask', 'app.py': '', ...(version === undefined ? {} : { '.python-version': version }) }), 'o/r').runtime?.python
    assert.equal(python('3.10\n'), '3.10')
    assert.equal(python('3.11.4'), '3.11.4')
    assert.equal(python('pypy@3.10'), undefined)
    assert.equal(python(undefined), undefined)
  })

  it("takes the Python line pyproject's requires-python asks for when the default is outside it", () => {
    const python = (range: string, pinned?: string): unknown =>
      detectManifest(
        project({
          'pyproject.toml': `[project]\nname = "a"\nrequires-python = "${range}"\n`,
          'app.py': '',
          ...(pinned ? { '.python-version': pinned } : {})
        }),
        'o/r'
      ).runtime?.python
    assert.equal(python('>=3.13'), '3.13', 'ArchiveBox')
    assert.equal(python('>=3.14.5,<3.15'), '3.14')
    assert.equal(python('>=3.8,<3.11'), '3.10', 'under its cap')
    assert.equal(python('>=3.9,<=3.10'), '3.10')
    assert.equal(python('>=3.11'), undefined, 'the default fits')
    assert.equal(python('>=3.11,<4'), undefined)
    assert.equal(python('>=3.13', '3.14'), '3.14', '.python-version wins')
    assert.equal(python('>=3.13,<3.12'), undefined, 'nothing meets it')
    assert.equal(python('~=2.7'), undefined, 'not a 3.x clause')
  })

  it('reads requires-python in linear time', () => {
    const started = Date.now()
    pythonLine(`${'>=3.1, '.repeat(20_000)}`)
    assert.ok(Date.now() - started < 500)
  })

  it('starts an Electron Forge application bundled at start through its own script', () => {
    const start = (pkg: Record<string, unknown>): unknown => detectManifest(project({ ...lock, 'package.json': pkg }), 'o/r').start
    const forge = { electron: '^44.0.0', '@electron-forge/cli': '^7.0.0', '@electron-forge/plugin-webpack': '^7.0.0' }
    const scripts = { start: 'electron-forge start' }
    assert.deepEqual(start({ main: '.webpack/main', scripts, devDependencies: forge }), { mode: 'command', run: 'npm start' })
    assert.deepEqual(start({ main: '.webpack/main', scripts: { ...scripts, build: 'webpack' }, devDependencies: forge }), { mode: 'electron' })
    assert.deepEqual(
      start({ main: 'main.js', scripts, devDependencies: { electron: '^44.0.0', '@electron-forge/cli': '^7.0.0' } }),
      { mode: 'electron' },
      'Forge without a bundler: the entry is in the sources'
    )
  })

  it('starts a web project with dev, then start, and never with its tests', () => {
    const start = (scripts: Record<string, string>): unknown =>
      detectManifest(project({ ...lock, 'package.json': { scripts } }), 'o/r').start
    assert.deepEqual(start({ dev: 'vite', start: 'node .' }), { mode: 'web', run: 'npm run dev' })
    assert.deepEqual(start({ start: 'node .' }), { mode: 'web', run: 'npm start' })
    assert.throws(() => start({ test: 'cypress run' }), /names no script that starts/, 'todomvc: its tests ran Cypress')
  })

  it('builds nothing without a build script, and names the project after its repository', () => {
    const m = detectManifest(project({ ...lock, 'package.json': { scripts: { start: 'node .' } } }), 'owner/repo')
    assert.deepEqual(m.build, [])
    assert.equal(m.name, 'owner/repo')
  })

  it('installs, builds and starts with pnpm or yarn after their lockfile, keyed on it', () => {
    const scripts = { build: 'vite build', dev: 'vite' }
    const pnpm = detectManifest(project({ 'pnpm-lock.yaml': '', 'package.json': { scripts } }), 'o/r')
    assert.deepEqual(pnpm.install, [{ run: 'pnpm install --config.dangerously-allow-all-builds=true' }])
    // Its dev server serves the sources: started before the production build, then after it should it need it.
    assert.deepEqual(pnpm.build, [])
    assert.deepEqual(pnpm.start, { mode: 'web', run: 'pnpm run dev' })
    assert.deepEqual(pnpm.fallbacks?.[0], { build: [{ run: 'pnpm run build' }], start: pnpm.start })
    assert.deepEqual(pnpm.cacheKeys?.node, ['pnpm-lock.yaml'])
    const workspace = detectManifest(project({ 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': 'packages:\n  - lib\n', 'package.json': { scripts } }), 'o/r')
    assert.deepEqual(workspace.build, [{ run: 'pnpm run build' }], 'a monorepo builds first: members need each other')
    const server = detectManifest(project({ 'pnpm-lock.yaml': '', 'package.json': { scripts: { build: 'tsc', dev: 'node server.js' } } }), 'o/r')
    assert.deepEqual(server.build, [{ run: 'pnpm run build' }], 'a script that is no known dev server keeps its build')
    const yarn = detectManifest(project({ 'yarn.lock': '', 'package.json': { scripts: { start: 'node .' } } }), 'o/r')
    assert.deepEqual(yarn.install, [{ run: 'yarn install' }])
    assert.deepEqual(yarn.start, { mode: 'web', run: 'yarn start' })
  })

  it("keeps a pnpm project's own list of dependencies allowed to build", () => {
    const scripts = { start: 'node .' }
    for (const files of [
      { 'pnpm-lock.yaml': '', 'package.json': { scripts, pnpm: { onlyBuiltDependencies: ['electron'] } } },
      { 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': 'packages:\n  - app\nonlyBuiltDependencies:\n  - electron\n', 'package.json': { scripts } }
    ]) {
      assert.deepEqual(detectManifest(project(files), 'o/r').install, [{ run: 'pnpm install' }])
    }
  })

  it('takes packageManager over the lockfiles, and still refuses bun', () => {
    const m = detectManifest(project({ ...lock, 'package.json': { packageManager: 'yarn@4.5.0', scripts: { start: 'node .' } } }), 'o/r')
    assert.deepEqual(m.install, [{ run: 'yarn install' }])
    for (const files of [{ 'bun.lockb': '', 'package.json': {} }, { 'package.json': { packageManager: 'bun@1.2.0' } }]) {
      assert.throws(() => detectManifest(project(files), 'o/r'), /uses bun, which is not supported/)
    }
    // A bun workspace: its apps' own package.json name no manager, yet npm cannot read `workspace:*` (react-starter-kit).
    const workspace = { 'bun.lock': '', 'package.json': { workspaces: ['apps/*'] }, 'apps/web/package.json': { scripts: { dev: 'vite' }, dependencies: { ui: 'workspace:*' } } }
    assert.throws(() => detectManifest(project(workspace), 'o/r'), /uses bun, which is not supported/)
  })

  it('uses npm when a package-lock sits next to another lockfile', () => {
    const m = detectManifest(project({ ...lock, 'yarn.lock': '', 'package.json': { scripts: { start: 'node .' } } }), 'o/r')
    assert.equal(m.install?.[0].run, 'npm install --dangerously-allow-all-scripts')
  })

  it('passes the engines range to the Node runtime as written', () => {
    const m = detectManifest(project({ ...lock, 'package.json': { engines: { node: '>=18' }, scripts: { start: 'node .' } } }), 'o/r')
    assert.equal(m.runtime?.node, '>=18')
  })
})

describe('detectManifest — Python', () => {
  it('installs the requirements and serves the entry point', () => {
    const m = detectManifest(project({ 'requirements.txt': 'flask', 'app.py': '' }), 'o/r')
    assert.deepEqual(m.install, [{ run: 'pip install -r requirements.txt' }])
    assert.deepEqual(m.start, { mode: 'web', run: 'python app.py' })
    assert.deepEqual(m.cacheKeys?.python, ['requirements.txt'])
  })

  it('finds requirements in api/ too', () => {
    const m = detectManifest(project({ 'api/requirements.txt': 'fastapi', 'server.py': '' }), 'o/r')
    assert.deepEqual(m.install, [{ run: 'pip install -r api/requirements.txt' }])
    assert.deepEqual(m.cacheKeys?.python, ['api/requirements.txt'])
  })

  it("takes the developers' requirements where the root file only installs production's (bakerydemo)", () => {
    const files = {
      'requirements.txt': '# Heroku\n-r requirements/production.txt\n',
      'requirements/base.txt': 'Django>=6.0\n',
      'requirements/production.txt': '-r base.txt\nuwsgi\n',
      'manage.py': ''
    }
    const m = detectManifest(project({ ...files, 'requirements/development.txt': '-r base.txt\nruff\n' }), 'o/r')
    assert.deepEqual(m.install, [{ run: 'pip install -r requirements/development.txt' }])
    assert.deepEqual(m.cacheKeys?.python, ['requirements/development.txt', 'requirements/base.txt'], 'what it includes is a key too')
    assert.deepEqual(detectManifest(project(files), 'o/r').install, [{ run: 'pip install -r requirements.txt' }], 'nothing for developers')
  })

  it('takes a requirements/ folder where nothing else lists dependencies', () => {
    const files = { 'requirements/base.txt': 'flask\n', 'app.py': '' }
    assert.deepEqual(detectManifest(project(files), 'o/r').install, [{ run: 'pip install -r requirements/base.txt' }])
    const tools = { ...files, 'requirements/local.txt': '-r base.txt\n', 'pyproject.toml': '[tool.ruff]\nline-length = 100\n' }
    assert.deepEqual(detectManifest(project(tools), 'o/r').install, [{ run: 'pip install -r requirements/local.txt' }])
    const listed = { ...files, 'pyproject.toml': '[project]\nname = "a"\ndependencies = ["flask"]\n' }
    assert.deepEqual(detectManifest(project(listed), 'o/r').install, [{ run: 'pip install -r pyproject.toml' }])
  })

  it('never follows an include out of the project, nor round in circles', () => {
    const m = detectManifest(project({ 'requirements.txt': '-r ../../secret.txt\n-r more.txt\n', 'more.txt': '-r requirements.txt\n', 'app.py': '' }), 'o/r')
    assert.deepEqual(m.cacheKeys?.python, ['requirements.txt', 'more.txt'])
  })

  it('serves a Flask application made by a package, as its tutorial does (cinemaempoa)', () => {
    const m = detectManifest(
      project({
        'requirements.txt': 'flask\n',
        'flaskr/__init__.py': 'def create_app():\n    return Flask(__name__)\n',
        'tests/__init__.py': 'app = create_app()\n',
        'conftest.py': 'app = create_app()\n',
        'scrape.py': "if __name__ == '__main__': run()\n"
      }),
      'o/r'
    )
    assert.deepEqual(m.start, { mode: 'web', run: 'python -m flask run --port {port}', port: 5000 })
    assert.deepEqual(m.env, { FLASK_APP: 'flaskr' })
  })

  it("last tries with what the project declares for its application apart (nicegui's website group)", () => {
    const pyproject = [
      '[project]', 'name = "a"', 'dependencies = ["fastapi"]', '',
      '[project.optional-dependencies]', 'web = ["jinja2"]', 'redis = ["redis"]', '',
      '[dependency-groups]', 'dev = [', '  {include-group = "website"},', ']', 'website = [', '  "isort",', ']', '',
      '[tool.x]', 'app = ["not a group"]'
    ].join('\n')
    const m = detectManifest(project({ 'pyproject.toml': pyproject, 'main.py': '' }), 'o/r')
    assert.deepEqual(m.install, [{ run: 'pip install -r pyproject.toml' }])
    assert.deepEqual(m.fallbacks, [{ build: [{ run: 'pip install -r pyproject.toml --extra web --group website' }], start: m.start }])
    validate(JSON.stringify(m), 'detected')
  })

  it('installs a pyproject.toml project, keyed on uv.lock too', () => {
    const m = detectManifest(
      project({ 'pyproject.toml': '[project]\ndependencies = ["fastapi"]', 'uv.lock': '', 'main.py': '' }),
      'o/r'
    )
    assert.equal(m.install?.at(-1)?.run, 'pip install -r .trymydev-locked.txt')
    assert.deepEqual(m.cacheKeys?.python, ['pyproject.toml', 'uv.lock'])
  })

  it('takes torch from the PyTorch index on NVIDIA machines, only the packages listed', () => {
    const m = detectManifest(project({ 'requirements.txt': 'numpy\ntorch>=2.4\ntorchsde\ntorchaudio', 'main.py': '' }), 'o/r')
    assert.deepEqual(m.install, [
      { run: `pip install torch torchaudio --index-url ${CUDA}`, when: { gpu: 'nvidia' } },
      { run: 'pip install -r requirements.txt' }
    ])
  })

  it('finds torch among pyproject dependencies too', () => {
    const m = detectManifest(project({ 'pyproject.toml': 'dependencies = [\n  "torch==2.6",\n  "torchvision",\n]', 'app.py': '' }), 'o/r')
    assert.equal(m.install?.[0]?.run, `pip install torch torchvision --index-url ${CUDA}`)
  })

  it('serves a Django project on a free port', () => {
    const m = detectManifest(project({ 'requirements.txt': 'django', 'manage.py': '' }), 'o/r')
    assert.deepEqual(m.start, { mode: 'web', run: 'python manage.py runserver 127.0.0.1:{port}', port: 8000 })
    assert.deepEqual(m.build, [{ run: 'python manage.py migrate --noinput' }], 'its database made first')
    assert.deepEqual(m.fallbacks?.at(-1), { start: m.start }, 'and started without it when that fails')
  })

  it('serves a FastAPI application through uvicorn before running its script', () => {
    const app = 'from fastapi import FastAPI\n\napi: FastAPI = FastAPI(title="x")\n'
    const m = detectManifest(project({ 'requirements.txt': 'fastapi[standard]\n', 'main.py': app }), 'o/r')
    assert.deepEqual(m.start, { mode: 'web', run: 'python -m uvicorn main:api --host 127.0.0.1 --port {port}', port: 8000 })
    assert.equal((m.fallbacks?.[0]?.start as { run?: string } | undefined)?.run, 'python main.py')
    const nested = detectManifest(project({ 'pyproject.toml': 'dependencies = ["fastapi"]', 'src/app/main.py': 'app = FastAPI()\n' }), 'o/r')
    assert.deepEqual(nested.start, { mode: 'web', run: 'python -m uvicorn app.main:app --host 127.0.0.1 --port {port}', port: 8000, cwd: 'src' })
    assert.equal((detectManifest(project({ 'requirements.txt': 'flask', 'main.py': 'app = FastAPI()' }), 'o/r').start as { run?: string }).run, 'python main.py')
  })

  it('prefers a Python entry point over npm scripts', () => {
    const m = detectManifest(
      project({ ...lock, 'package.json': { scripts: { dev: 'vite' } }, 'requirements.txt': '', 'main.py': '' }),
      'o/r'
    )
    assert.deepEqual(m.start, { mode: 'web', run: 'python main.py' })
    assert.equal(m.install?.length, 2)
  })

  it('runs the one top-level script meant to be run', () => {
    const m = detectManifest(
      project({ 'requirements.txt': 'numpy', 'UVR.py': "if __name__ == '__main__':\n    main()\n", 'separate.py': 'def f(): pass\n' }),
      'o/r'
    )
    assert.deepEqual(m.start, { mode: 'command', run: 'python UVR.py' })
  })

  it('never takes setup.py for the script to run (pyLoad)', () => {
    const m = detectManifest(project({ 'pyproject.toml': '', 'setup.py': "if __name__ == '__main__':\n    setup()\n", 'src/pyload/__main__.py': '' }), 'o/r')
    assert.deepEqual(m.start, { mode: 'web', run: 'python -m pyload', cwd: 'src' })
  })

  it('installs a package that reads its own installed metadata, never one that does not (nicegui)', () => {
    const pyproject = '[build-system]\nrequires = ["poetry-core"]\n\n[project]\nname = "nice-gui"\nversion = "1.0"\n'
    const reads = { 'pyproject.toml': pyproject, 'main.py': 'from nice_gui import ui', 'nice_gui/version.py': "import importlib.metadata\n__version__ = importlib.metadata.version('nice_gui')\n" }
    const steps = (files: Record<string, string>) => detectManifest(project(files), 'o/r').install?.map((step) => step.run)
    assert.deepEqual(steps(reads), ['pip install -r pyproject.toml', 'pip install -e .'])
    assert.deepEqual(steps({ ...reads, 'nice_gui/version.py': "__version__ = '1.0'\n" }), ['pip install -r pyproject.toml'])
    assert.deepEqual(steps({ ...reads, 'pyproject.toml': pyproject.replace(/\[build-system\][^[]*/, '') }), ['pip install -r pyproject.toml'])
    assert.deepEqual(steps({ ...reads, 'nice_gui/version.py': '', 'tests/t.py': "version('nice-gui')" }), ['pip install -r pyproject.toml'])
    // Through a helper of its own (Radicale's `utils.package_version("radicale")`), the project's name in any case.
    assert.deepEqual(steps({ ...reads, 'nice_gui/version.py': 'VERSION = utils.package_version("Nice-GUI")\n' }), ['pip install -r pyproject.toml', 'pip install -e .'])
    assert.deepEqual(steps({ ...reads, 'nice_gui/version.py': 'x = myversion("nice-gui")\n' }), ['pip install -r pyproject.toml'])
  })

  it('installs the versions a uv lockfile holds, and what Poetry 1 lists under its own table', () => {
    const steps = (files: Record<string, string>) => detectManifest(project({ 'main.py': '', ...files }), 'o/r').install?.map((step) => step.run)
    const pep621 = '[project]\nname = "x"\ndependencies = ["fastapi"]\n'
    assert.deepEqual(steps({ 'pyproject.toml': pep621, 'uv.lock': 'version = 1' }), [
      'uv export --frozen --no-emit-project --no-hashes --output-file .trymydev-locked.txt',
      'pip install -r .trymydev-locked.txt'
    ])
    assert.deepEqual(steps({ 'pyproject.toml': pep621 }), ['pip install -r pyproject.toml'], 'no lockfile: as before')
    const poetry = '[tool.poetry]\nname = "x"\n\n[tool.poetry.dependencies]\npython = "^3.10"\nflask = "^3"\n\n[build-system]\nrequires = ["poetry-core"]\n'
    assert.deepEqual(steps({ 'pyproject.toml': poetry }), ['pip install -e .'])
    assert.deepEqual(steps({ 'pyproject.toml': poetry, 'requirements.txt': 'x' }), ['pip install -r requirements.txt'], 'its requirements file first')
  })

  it('runs a game or a desktop window as a command: it serves no address (Masendor)', () => {
    const game = detectManifest(project({ 'requirements.txt': 'pygame-ce==2.5\nnumpy\n', 'main.py': 'run()' }), 'o/r')
    assert.deepEqual(game.start, { mode: 'command', run: 'python main.py' })
    const qt = detectManifest(project({ 'requirements.txt': 'PyQt6\n', 'app.py': 'run()' }), 'o/r')
    assert.deepEqual(qt.start, { mode: 'command', run: 'python app.py' })
    const web = detectManifest(project({ 'requirements.txt': 'pygame\nflask\n', 'main.py': 'run()' }), 'o/r')
    assert.deepEqual(web.start, { mode: 'web', run: 'python main.py' }, 'a web server beside it serves the page')
  })

  it('prefers the desktop application to a mobile build beside it', () => {
    const pkg = { name: 'chat', main: 'out/main.js', devDependencies: { electron: '^38.0.0', '@capacitor/android': '^7.0.0' } }
    const m = detectManifest(project({ 'package.json': JSON.stringify(pkg), 'pnpm-lock.yaml': '' }), 'o/r')
    assert.equal((m.start as { mode: string }).mode, 'electron')
  })

  it('explains a Python project without an entry point it knows', () => {
    assert.throws(() => detectManifest(project({ 'requirements.txt': 'flask' }), 'o/r'), /no entry point TryMyDev recognises/)
  })
})

describe('detectManifest — anything else', () => {
  it('gives up with advice on a project it cannot recognise', () => {
    assert.throws(() => detectManifest(project({ 'README.md': '# hi' }), 'o/r'), /could not be recognised automatically/)
  })

  it('serves a page with nothing to install through Python, on the loopback', () => {
    const m = detectManifest(project({ 'index.html': '<h1>2048</h1>', 'style.css': '' }), '2048')
    assert.deepEqual(m.install, [])
    assert.deepEqual(m.start, { mode: 'web', run: 'python -m http.server {port} --bind 127.0.0.1', port: 8000 })
    assert.throws(() => detectManifest(project({ 'docs/index.html': '' }), 'o/r'), /could not be recognised/, 'only a page at the root')
  })

  it('runs a Python package with a __main__.py as python -m, at the root or under src', () => {
    const root = detectManifest(project({ 'pyproject.toml': '', 'glances/__main__.py': '', 'tests/__main__.py': '' }), 'o/r')
    assert.deepEqual(root.start, { mode: 'web', run: 'python -m glances' })
    assert.equal(root.fallbacks, undefined, 'tests/ is not the application')
    const src = detectManifest(project({ 'pyproject.toml': '', 'src/pyload/__main__.py': '' }), 'o/r')
    assert.deepEqual(src.start, { mode: 'web', run: 'python -m pyload', cwd: 'src' })
    const script = detectManifest(project({ 'requirements.txt': '', 'run.py': "if __name__ == '__main__': pass", 'pkg/__main__.py': '' }), 'o/r')
    assert.deepEqual(script.start, { mode: 'command', run: 'python run.py' }, 'a top-level script still comes first')
  })

  it('produces manifests that pass validation', () => {
    for (const files of [
      { ...lock, 'package.json': { devDependencies: { electron: '42' } } },
      { ...lock, 'package.json': { scripts: { dev: 'vite' } } },
      { 'requirements.txt': 'torch', 'main.py': '' },
      { 'pyproject.toml': '', 'manage.py': '' },
      { 'index.html': '<h1>2048</h1>' },
      { 'pyproject.toml': '', 'src/pyload/__main__.py': '' }
    ]) {
      const m = detectManifest(project(files), 'o/r')
      assert.doesNotThrow(() => validate(JSON.stringify(m), 'detected'))
    }
  })
})

describe('detectManifest — mobile', () => {
  const gradle = { gradlew: '#!/bin/sh', 'settings.gradle': '' }

  it('builds a Flutter project into a debug APK started on Android', () => {
    const m = detectManifest(project({ 'pubspec.yaml': 'name: hello_app\nflutter:\n  uses-material-design: true\n' }), 'o/r')
    assert.equal(m.name, 'hello_app')
    assert.deepEqual(m.install, [{ run: 'flutter pub get' }])
    assert.deepEqual(m.build, [{ run: 'flutter build apk --debug' }])
    assert.deepEqual(m.start, { mode: 'android', apk: 'build/app/outputs/flutter-apk/app-debug.apk' })
    validate(JSON.stringify(m), 'detected')
  })

  it('builds an Android project with its own Gradle wrapper', () => {
    const m = detectManifest(
      project({ gradlew: '', 'settings.gradle.kts': 'rootProject.name = "Notes"\ninclude(":app")' }),
      'o/r'
    )
    assert.equal(m.name, 'Notes')
    assert.deepEqual(m.build, [{ run: 'gradlew assembleDebug' }])
    assert.deepEqual(m.start, { mode: 'android' })
  })

  it('builds React Native into a release APK, which carries its JavaScript', () => {
    const m = detectManifest(
      project({ ...lock, 'package.json': { name: 'rn', dependencies: { 'react-native': '0.80.0' } }, ...prefixed('android/', gradle) }),
      'o/r'
    )
    assert.deepEqual(m.install, [{ run: 'npm install --dangerously-allow-all-scripts' }])
    assert.deepEqual(m.build, [{ run: 'gradlew assembleRelease', cwd: 'android' }])
    assert.deepEqual(m.start, { mode: 'android', apk: 'android/app/build/outputs/apk/release' })
  })

  it('syncs a Capacitor project into its Android shell before Gradle', () => {
    const m = detectManifest(
      project({
        ...lock,
        'package.json': { name: 'cap', scripts: { build: 'vite build' }, dependencies: { '@capacitor/android': '^7.0.0' } },
        ...prefixed('android/', gradle)
      }),
      'o/r'
    )
    assert.deepEqual(
      m.build?.map((s) => s.run),
      ['npm run build', 'npx cap sync android', 'gradlew assembleDebug']
    )
  })

  it('runs an Expo project without an android folder in Expo Go, on a free port', () => {
    const m = detectManifest(project({ ...lock, 'package.json': { name: 'ex', dependencies: { expo: '^54.0.0', 'react-native': '0.81.0' } } }), 'o/r')
    assert.deepEqual(m.start, { mode: 'expo', run: 'npx expo start --port {port}', port: 8081 })
    validate(JSON.stringify(m), 'detected')
  })

  it('still refuses yarn for a mobile project', () => {
    assert.throws(
      () => detectManifest(project({ 'yarn.lock': '', 'package.json': { dependencies: { expo: '^54.0.0' } } }), 'o/r'),
      /uses yarn/
    )
  })
})

function prefixed(prefix: string, files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(files).map(([name, content]) => [`${prefix}${name}`, content]))
}

describe('readmeHints', () => {
  const fence = (lang: string, body: string): string => '```' + lang + '\n' + body + '\n```\n'

  it('installs the requirement files the README installs besides the usual one (HivisionIDPhotos)', () => {
    const m = detectManifest(
      project({
        'requirements.txt': 'onnxruntime',
        'requirements-app.txt': 'gradio',
        'requirements-dev.txt': 'pytest',
        'app.py': '',
        'README.md':
          fence('bash', 'pip install -r requirements.txt\npip install -r requirements-app.txt') +
          fence('bash', 'pip install -r requirements-dev.txt\npip install -r missing.txt\npython scripts/download_model.py --models all') +
          fence('python', 'python inference.py -i demo/x.jpg')
      }),
      'o/r'
    )
    assert.deepEqual(m.install, [{ run: 'pip install -r requirements.txt -r requirements-app.txt' }])
    assert.deepEqual(m.cacheKeys?.python, ['requirements.txt', 'requirements-app.txt'])
    assert.deepEqual(m.start, { mode: 'web', run: 'python app.py' })
    assert.equal(m.fallbacks, undefined)
  })

  it('starts a package script the README runs, after those package.json names (Beekeeper)', () => {
    const m = detectManifest(
      project({
        'pnpm-lock.yaml': '',
        'package.json': { scripts: { 'bks:dev': 'x', 'bks:build': 'y', lint: 'z' }, devDependencies: { electron: '^33.0.0' } },
        'README.md': fence('bash', '$ cd beekeeper-studio/\nmise install # node and pnpm\npnpm install\npnpm run bks:dev ## the app will now start\npnpm lint && pnpm bks:build')
      }),
      'o/r'
    )
    assert.deepEqual(m.start, { mode: 'electron' })
    assert.deepEqual(m.fallbacks, [{ start: { mode: 'command', run: 'pnpm run bks:dev' } }])
  })

  it('tries a top-level script the README runs as it is, never one with arguments to choose from', () => {
    const dir = project({
      'requirements.txt': 'x',
      'launch.py': '',
      'main.py': '',
      'README.md': fence('', 'python launch.py\npython main.py --dry-run\npython3 ../outside.py') + fence('json', 'python json.py')
    })
    assert.deepEqual(readmeHints(dir), { requirements: [], python: ['launch.py'], scripts: [] })
    const m = detectManifest(dir, 'o/r')
    assert.deepEqual(m.start, { mode: 'web', run: 'python main.py' })
    assert.deepEqual(m.fallbacks, [{ start: { mode: 'web', run: 'python launch.py' } }])
  })

  it('installs a requirement file only the README names when the usual ones are missing, never one per machine', () => {
    const dir = project({
      'requirements/base.txt': 'flask',
      'requirements/cuda.txt': 'torch',
      'server.py': '',
      'CONTRIBUTING.md': fence('sh', 'cd x && pip install -r requirements/base.txt; python -m pip install -r requirements/cuda.txt')
    })
    assert.deepEqual(detectManifest(dir, 'o/r').install, [{ run: 'pip install -r requirements/base.txt' }])
  })
})

describe('detectManifest — 100 repositories of 2026-12-03', () => {
  const scripts = { start: 'node .' }

  it('reads the Node a project asks for in engines, devEngines, .nvmrc and .node-version', () => {
    const node = (files: Record<string, unknown>): unknown => detectManifest(project({ ...lock, ...files }), 'o/r').runtime?.node
    assert.equal(node({ 'package.json': { scripts, devEngines: { runtime: { name: 'node', version: '>=v24.11.0' } } } }), '>=v24.11.0', 'nodejs.org')
    assert.equal(node({ 'package.json': { scripts }, '.nvmrc': 'v24.22.3\n' }), '24.22.3', 'vscode')
    assert.equal(node({ 'package.json': { scripts }, '.node-version': '20' }), '20')
    assert.equal(node({ 'package.json': { scripts, engines: { node: '>=22' } }, '.nvmrc': '24.1.0' }), '24.1.0', 'an exact file meeting the range is more precise')
    assert.equal(node({ 'package.json': { scripts, engines: { node: '^20' } }, '.nvmrc': '24.1.0' }), '^20', 'engines wins over a file it refuses')
    assert.equal(node({ 'package.json': { scripts }, '.nvmrc': 'lts/iron' }), undefined)
  })

  it('asks for a newer Node when a dependency needs one, never an older one (AdminLTE, super-productivity)', () => {
    const npm = (pkg: Record<string, unknown>, engines: Record<string, string>, extra: Record<string, unknown> = {}): unknown => {
      const packages = Object.fromEntries(Object.entries(engines).map(([name, node]) => [`node_modules/${name}`, { engines: { node } }]))
      const files = { 'package.json': { scripts, ...pkg }, 'package-lock.json': { lockfileVersion: 3, packages }, ...extra }
      return detectManifest(project(files), 'o/r').runtime?.node
    }
    const deps = { devDependencies: { astro: '^5', eslint: '^9' } }
    assert.equal(npm({ ...deps, engines: { node: '>=20' } }, { astro: '>=22.99.0', eslint: '>=18' }), '>=20 >=22.99.0')
    assert.equal(npm(deps, { astro: '>=22.99.0' }), '>=22.99.0', 'nothing asked by the project')
    assert.equal(npm(deps, { astro: '^20.0.0' }, { '.nvmrc': '22.23.3' }), '22.23.3', 'a cap does not overrule the project')
    assert.equal(npm(deps, { astro: '>=22.99.0' }, { '.nvmrc': '22.23.3' }), '>=22.23.3 >=22.99.0')
    assert.equal(npm(deps, { astro: 'node 18' }), undefined, 'a range it cannot read')
    assert.equal(npm({ engines: { node: '>=20' } }, { astro: '>=22.99.0' }), '>=20', 'only direct dependencies')
    // `.nvmrc` 20 leaves the shipped 22 out: any 20 could be taken, 20.5.1 already on disk (realworld-svelte).
    const svelte = { devDependencies: { '@sveltejs/vite-plugin-svelte': '^6' } }
    const wanted = npm(svelte, { '@sveltejs/vite-plugin-svelte': '^20.19 || ^22.12 || >=24' }, { '.nvmrc': '20' }) as string
    assert.equal(satisfies('20.5.1', wanted), false)
    assert.equal(satisfies('20.19.5', wanted), true)
    assert.equal(npm(svelte, { '@sveltejs/vite-plugin-svelte': '>=18' }, { '.nvmrc': '20' }), '20', 'a range its line already meets')
    const both = { devDependencies: { '@sveltejs/vite-plugin-svelte': '^6', 'sanitize-html': '^2' } }
    const engines = { '@sveltejs/vite-plugin-svelte': '^20.19 || ^22.12 || >=24', 'sanitize-html': '>=22.12.0' }
    const locked = npm(both, engines, { '.nvmrc': '20' }) as string
    assert.equal(satisfies('22.23.2', locked), true, 'the lockfile over a line-only .nvmrc it contradicts')
    assert.equal(npm({ ...both, engines: { node: '20' } }, engines), '20', 'never over engines.node')

    const pnpmLock = [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .: {}',
      'packages:',
      '',
      "  '@astrojs/mdx@4.0.0':",
      '    resolution: {integrity: sha512-x}',
      "    engines: {node: '>=22.99.0'}",
      '',
      '  eslint@9.0.0:',
      '    resolution: {integrity: sha512-y}',
      "    engines: {node: ^18.18.0 || ^20.9.0 || >=21.1.0, npm: '>=9'}",
      '',
      'snapshots:',
      ''
    ].join('\n')
    const pnpm = detectManifest(project({ 'pnpm-lock.yaml': pnpmLock, 'package.json': { scripts, devDependencies: { '@astrojs/mdx': '^4', eslint: '^9' } } }), 'o/r')
    assert.equal(pnpm.runtime?.node, '>=22.99.0')
  })

  it('runs the pnpm or yarn version engines asks for through Corepack, when nothing pins one (Flowise)', () => {
    const m = detectManifest(project({ 'pnpm-lock.yaml': '', 'package.json': { engines: { pnpm: '^10.26.0' }, scripts: { build: 'x', dev: 'y' } } }), 'o/r')
    assert.deepEqual(m.install, [{ run: 'corepack pnpm@^10.26.0 install --config.dangerously-allow-all-builds=true' }])
    assert.deepEqual(m.build, [{ run: 'corepack pnpm@^10.26.0 run build' }])
    assert.deepEqual(m.start, { mode: 'web', run: 'corepack pnpm@^10.26.0 run dev' })
    const spaced = detectManifest(project({ 'pnpm-lock.yaml': '', 'package.json': { engines: { pnpm: '>=9 <11' }, scripts } }), 'o/r')
    assert.deepEqual(spaced.install?.[0], { run: 'corepack "pnpm@>=9 <11" install --config.dangerously-allow-all-builds=true' })
    const pinned = detectManifest(project({ 'pnpm-lock.yaml': '', 'package.json': { packageManager: 'pnpm@10.26.0', engines: { pnpm: '^10' }, scripts } }), 'o/r')
    assert.equal(pinned.install?.[0].run, 'pnpm install --config.dangerously-allow-all-builds=true')
    validate(JSON.stringify(m), 'detected')
  })

  it("starts a framework's dev server before a start that serves a build never made (next-learn)", () => {
    const m = detectManifest(project({ ...lock, 'app/page.tsx': '', 'package.json': { scripts: { start: 'next start' }, dependencies: { next: '15' } } }), 'o/r')
    assert.deepEqual(m.start, { mode: 'web', run: 'npx next dev --port {port}', port: 3000 })
    assert.deepEqual(m.fallbacks, [{ start: { mode: 'web', run: 'npm start' } }])
    // No `app` nor `pages` at the root: the course folders below are the applications.
    const course = detectManifest(
      project({
        ...lock,
        'package.json': { scripts: { start: 'next start', lint: 'eslint .' }, dependencies: { next: '15' } },
        'basics/demo/package.json': { scripts: { dev: 'next dev' }, dependencies: { next: '15' } },
        'basics/demo/pages/index.js': ''
      }),
      'o/r'
    )
    assert.deepEqual(course.start, { mode: 'web', run: 'npm run dev', cwd: 'basics/demo' })
    const bare = detectManifest(project({ ...lock, 'package.json': { devDependencies: { vite: '6' } } }), 'o/r')
    assert.deepEqual(bare.start, { mode: 'web', run: 'npx vite --port {port} --strictPort', port: 5173 })
  })

  it("starts a workspace's application in its folder when the root starts none (element-web)", () => {
    const dir = project({
      'pnpm-lock.yaml': '',
      'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\n  - "packages/*"\n',
      'package.json': { scripts: { lint: 'x', test: 'y' } },
      'apps/web/package.json': { scripts: { start: 'webpack serve' }, devDependencies: { 'webpack-dev-server': '5' } },
      'packages/lib/package.json': { scripts: { dev: 'tsc -w' } }
    })
    const m = detectManifest(dir, 'o/r')
    assert.deepEqual(m.install, [{ run: 'pnpm install --config.dangerously-allow-all-builds=true' }], 'installed at the root')
    assert.deepEqual(m.start, { mode: 'web', run: 'pnpm run start', cwd: 'apps/web' })
    assert.equal(m.fallbacks, undefined, 'a library is no application')
    validate(JSON.stringify(m), 'detected')
  })

  it('takes a member whose script runs a dev server itself, and a framework through pnpm (vue-vben-admin)', () => {
    const dir = project({
      'pnpm-lock.yaml': '',
      'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\n',
      'package.json': { scripts: { dev: 'turbo-run dev' }, devDependencies: { vite: '8' } },
      'apps/web-antd/package.json': { scripts: { dev: 'pnpm vite --mode development' } }
    })
    const m = detectManifest(dir, 'o/r')
    const starts = [m.start, ...(m.fallbacks ?? []).map((f) => f.start)]
    assert.deepEqual(starts.slice(0, 3), [
      { mode: 'web', run: 'pnpm run dev', cwd: 'apps/web-antd' },
      { mode: 'web', run: 'pnpm run dev' },
      { mode: 'web', run: 'pnpm exec vite --port {port} --strictPort', port: 5173 }
    ])
  })

  it('puts one application before a root dev that runs the whole workspace (turbo)', () => {
    const dir = project({
      'pnpm-lock.yaml': '',
      'package.json': { workspaces: ['apps/*'], scripts: { dev: 'turbo run dev --parallel' } },
      'apps/docs/package.json': { scripts: { dev: 'next dev' }, dependencies: { next: '15' } },
      'apps/www/package.json': { scripts: { dev: 'next dev' }, dependencies: { next: '15' } }
    })
    const m = detectManifest(dir, 'o/r')
    assert.deepEqual(m.start, { mode: 'web', run: 'pnpm run dev', cwd: 'apps/www' }, 'www before docs')
    assert.deepEqual(m.fallbacks?.map((f) => f.start), [
      { mode: 'web', run: 'pnpm run dev', cwd: 'apps/docs' },
      { mode: 'web', run: 'pnpm run dev' }
    ])
  })

  it('finds the application in a folder below an empty root, frontends first (bee-budget, GDevelop)', () => {
    const m = detectManifest(
      project({
        'README.md': '# x',
        'bee-backend/requirements.txt': 'flask',
        'bee-backend/app.py': '',
        'bee-frontend/package.json': { scripts: { dev: 'vite' } },
        'bee-frontend/package-lock.json': '{}'
      }),
      'o/r'
    )
    assert.deepEqual(m.install, [{ run: 'npm install --dangerously-allow-all-scripts', cwd: 'bee-frontend' }])
    assert.deepEqual(m.start, { mode: 'web', run: 'npm run dev', cwd: 'bee-frontend' })
    assert.deepEqual(m.cacheKeys?.node, ['bee-frontend/package-lock.json'])
    validate(JSON.stringify(m), 'detected')
    const deep = detectManifest(project({ 'Core/x.cpp': '', 'newIDE/app/package.json': { scripts: { start: 'react-scripts start' } } }), 'o/r')
    assert.deepEqual(deep.start, { mode: 'web', run: 'npm start', cwd: 'newIDE/app' })
  })

  it('serves a page below the root, or at the root when the Python beside it starts nothing (flowy, WorldCupROI)', () => {
    const below = detectManifest(project({ 'README.md': '', 'demo/index.html': '<p>', 'tests/index.html': '' }), 'o/r')
    assert.deepEqual(below.start, { mode: 'web', run: 'python -m http.server {port} --bind 127.0.0.1', port: 8000, cwd: 'demo' })
    const root = detectManifest(project({ 'requirements.txt': 'pandas', 'index.html': '<p>' }), 'o/r')
    assert.deepEqual(root.start, { mode: 'web', run: 'python -m http.server {port} --bind 127.0.0.1', port: 8000 })
    assert.throws(() => detectManifest(project({ 'README.md': '', 'docs/index.html': '' }), 'o/r'), /could not be recognised/)
  })

  it('runs a Streamlit application with streamlit run (demo-uber-nyc-pickups)', () => {
    const m = detectManifest(project({ 'requirements.txt': 'streamlit>=1\npandas', 'streamlit_app.py': 'import streamlit as st\n', 'util.py': '' }), 'o/r')
    assert.deepEqual(m.start, {
      mode: 'web',
      run: 'python -m streamlit run streamlit_app.py --server.port {port} --server.headless true --browser.gatherUsageStats false',
      port: 8501
    })
    const inApp = detectManifest(project({ 'pyproject.toml': 'dependencies = ["streamlit"]', 'app/main.py': 'from streamlit import x' }), 'o/r')
    assert.match((inApp.start as { run: string }).run, /streamlit run app\/main\.py/)
  })

  it('serves a Flask application named in .flaskenv or made by a top-level script (Tamari, flasky)', () => {
    const tamari = detectManifest(project({ 'requirements.txt': 'Flask==2.0', '.flaskenv': 'FLASK_APP=tamari.py\n', 'tamari.py': 'from app import app' }), 'o/r')
    assert.deepEqual(tamari.env, { FLASK_APP: 'tamari.py' })
    assert.deepEqual(tamari.start, { mode: 'web', run: 'python -m flask run --port {port}', port: 5000 })
    const flasky = detectManifest(project({ 'requirements.txt': 'flask', 'flasky.py': 'app = create_app("default")', 'config.py': '' }), 'o/r')
    assert.deepEqual(flasky.env, { FLASK_APP: 'flasky.py' })
    assert.equal(detectManifest(project({ 'requirements.txt': 'fastapi', 'main.py': '' }), 'o/r').env, undefined)
  })

  it("runs pyproject's scripts that serve a page from their module (mitmproxy's mitmweb)", () => {
    const toml = '[project]\nname = "m"\n[project.scripts]\nmitmproxy = "mitmproxy.tools.main:mitmproxy"\nmitmweb = "mitmproxy.tools.main:mitmweb"\n[tool.x]\ny = 1\n'
    const m = detectManifest(project({ 'pyproject.toml': toml, 'mitmproxy/__init__.py': '' }), 'o/r')
    assert.deepEqual(m.start, { mode: 'web', run: 'python -c "import sys; from mitmproxy.tools.main import mitmweb; sys.exit(mitmweb())"' })
    assert.equal(m.fallbacks, undefined, 'a console tool is not started')
    const src = detectManifest(project({ 'pyproject.toml': '[project.scripts]\nmy-gui = "pkg.gui:main"\n', 'src/pkg/__init__.py': '' }), 'o/r')
    assert.deepEqual(src.start, { mode: 'web', run: 'python -c "import sys; from pkg.gui import main; sys.exit(main())"', cwd: 'src' })
  })

  it('installs a project with only a setup.py (TerraCraft)', () => {
    const m = detectManifest(project({ 'setup.py': 'setup()', 'main.py': '' }), 'o/r')
    assert.deepEqual(m.install, [{ run: 'pip install .' }])
    assert.deepEqual(m.start, { mode: 'web', run: 'python main.py' })
  })

  it('holds node-sass projects to the Node it supports, and lets webpack 4 hash on OpenSSL 3', () => {
    const sass = detectManifest(project({ ...lock, 'package.json': { scripts, devDependencies: { 'node-sass': '^4.14.1' } } }), 'o/r')
    assert.equal(sass.runtime?.node, '14')
    assert.equal(sass.env, undefined)
    const ranged = detectManifest(project({ ...lock, 'package.json': { scripts, engines: { node: '>=10' }, devDependencies: { 'node-sass': '^6.0.0' } } }), 'o/r')
    assert.equal(ranged.runtime?.node, '16')
    const locked = (version: string): string => JSON.stringify({ packages: { 'node_modules/webpack': { version } } }, null, 2)
    const env = (files: Record<string, unknown>): unknown => detectManifest(project(files), 'o/r').env
    assert.deepEqual(env({ 'package-lock.json': locked('4.44.2'), 'package.json': { scripts, devDependencies: { webpack: '^4.0.0' } } }), {
      NODE_OPTIONS: '--openssl-legacy-provider'
    })
    assert.equal(env({ 'package-lock.json': locked('4.47.0'), 'package.json': { scripts } }), undefined, '4.47 has its own MD4: vue-element-admin')
    assert.deepEqual(env({ ...lock, 'package.json': { scripts, dependencies: { 'react-scripts': '4.0.3' } } }), { NODE_OPTIONS: '--openssl-legacy-provider' })
    assert.equal(env({ ...lock, 'package.json': { scripts, dependencies: { 'react-scripts': '4.0.3', electron: '30' } } }), undefined, 'Electron refuses it')
    assert.equal(env({ ...lock, 'package.json': { scripts, devDependencies: { webpack: '^5.0.0' } } }), undefined)
  })

  it('gives node-sass a Python with distutils, read from package.json or through gulp-sass in the lockfile', () => {
    const py = (files: Record<string, unknown>): string | undefined => {
      const dir = project(files)
      return gypPython(dir, readPackage(dir)!)
    }
    assert.equal(py({ 'package.json': { devDependencies: { 'node-sass': '^7.0.1' } } }), '3.11')
    const viaGulp = JSON.stringify({ packages: { 'node_modules/node-sass': { version: '9.0.0' } } }, null, 2)
    assert.equal(py({ 'package-lock.json': viaGulp, 'package.json': { devDependencies: { 'gulp-sass': '^5' } } }), '3.11')
    assert.equal(py({ 'package.json': { devDependencies: { 'node-sass': '^4.14.1' } } }), undefined, "node-gyp 3 wants Python 2, which uv lacks")
    assert.equal(py({ 'package.json': { devDependencies: { sass: '^1' } } }), undefined)
  })

  it('gives a node-gyp 5 to 9 pinned in any lockfile the same Python, and node-gyp 10 none', () => {
    const py = (files: Record<string, unknown>): string | undefined => {
      const dir = project({ 'package.json': {}, ...files })
      return gypPython(dir, readPackage(dir)!)
    }
    const npm = (version: string, at = 'node_modules/node-gyp'): string => JSON.stringify({ packages: { [at]: { version } } }, null, 2)
    assert.equal(py({ 'package-lock.json': npm('8.4.1') }), '3.11', 'MIDI2.0Workbench')
    assert.equal(py({ 'package-lock.json': npm('9.4.1', 'node_modules/app-builder-lib/node_modules/node-gyp') }), '3.11')
    assert.equal(py({ 'package-lock.json': npm('10.0.1') }), undefined)
    assert.equal(py({ 'package-lock.json': npm('3.8.0') }), undefined, 'Python 2')
    assert.equal(py({ 'package-lock.json': npm('9.1.0', 'node_modules/@electron/node-gyp') }), '3.11')
    assert.equal(py({ 'pnpm-lock.yaml': 'packages:\n\n  node-gyp@9.4.0:\n    resolution: {}\n' }), '3.11', 'hyper')
    assert.equal(py({ 'pnpm-lock.yaml': "packages:\n  /node-gyp/8.4.1:\n    resolution: {}\n" }), '3.11')
    assert.equal(py({ 'pnpm-lock.yaml': "packages:\n  '@electron/node-gyp@10.2.0':\n" }), undefined)
    assert.equal(py({ 'yarn.lock': 'node-gyp@^9.0.0:\n  version "9.3.1"\n' }), '3.11')
    assert.equal(py({ 'yarn.lock': '"node-gyp@npm:latest":\n  version: 11.2.0\n' }), undefined)
  })
})

describe('detectManifest — a hostile checkout, before approval', () => {
  const ways = (m: ReturnType<typeof detectManifest>): Array<{ run?: string; cwd?: string }> =>
    [m.start, ...(m.fallbacks ?? []).map((way) => way.start)].map((start) => start as { run?: string; cwd?: string })

  const quick = (files: Record<string, unknown>): number => {
    const dir = project(files)
    const started = performance.now()
    detectManifest(dir, 'o/r')
    return performance.now() - started
  }

  it('reads README fences, comments and pnpm-workspace.yaml in linear time', () => {
    const run = 60_000
    assert.ok(quick({ 'package.json': { scripts: { dev: 'vite' } }, 'README.md': '```' + ' '.repeat(run) }) < 500, 'fence')
    assert.ok(quick({ 'package.json': { scripts: { dev: 'vite' } }, 'README.md': '```sh\nnpm run dev' + ' '.repeat(run) + 'x\n```\n' }) < 500, 'comment')
    assert.ok(quick({ 'package.json': { scripts: { dev: 'vite' } }, 'pnpm-workspace.yaml': '\n'.repeat(run) }) < 500, 'workspace')
  })

  it('reads Python and Flutter files full of blank lines in linear time (`^\\s*` spanned lines)', () => {
    const blank = '\n'.repeat(60_000)
    const pyproject = `[build-system]\nrequires = []\n[project]\nname = "x"\n[project.scripts]\n${blank}`
    assert.ok(quick({ 'pyproject.toml': pyproject, 'main.py': '' }) < 500, 'project scripts')
    assert.ok(quick({ 'requirements.txt': `flask\nstreamlit\n${blank}`, 'app.py': blank, '.flaskenv': blank }) < 500, 'requirements')
    const started = performance.now()
    assert.throws(() => detectManifest(project({ 'pubspec.yaml': blank }), 'o/r'), /could not be recognised/)
    assert.ok(performance.now() - started < 500, 'pubspec')
  })

  it('never starts a folder outside the checkout a workspace pattern climbs to', () => {
    const m = detectManifest(
      project({
        'package.json': { scripts: { build: 'tsc' }, workspaces: ['apps/*', 'a/../../other/*', 'a/../../other'] },
        'pnpm-workspace.yaml': "packages:\n  - 'a/../..'\n",
        'apps/web/package.json': { scripts: { dev: 'vite' } },
        'a/.keep': ''
      }),
      'o/r'
    )
    const cwds = ways(m).map((start) => start?.cwd).filter(Boolean)
    assert.deepEqual([...new Set(cwds)], ['apps/web'])
  })

  it('takes no script shaped like an option from the README, and no file name holding a space', () => {
    const hints = readmeHints(project({ 'README.md': '```sh\nnpm run --userconfig=x-dev\n```\n' }), { '--userconfig=x-dev': 'vite' })
    assert.deepEqual(hints.scripts, [])
    const m = detectManifest(project({ 'requirements.txt': 'streamlit\n', 'my app.py': 'import streamlit as st\n', 'home.py': 'import streamlit\n' }), 'o/r')
    const runs = ways(m).map((start) => start?.run ?? '')
    assert.ok(runs.some((run) => run.includes('streamlit run home.py')) && !runs.some((run) => run.includes('my app.py')), JSON.stringify(runs))
  })

  it('takes a file bigger than any real one for absent', () => {
    const m = detectManifest(project({ 'package.json': { scripts: { dev: 'vite' } }, 'README.md': '```sh\nnpm run serve:app\n```\n' + 'x'.repeat(2 * 1024 * 1024) }), 'o/r')
    assert.ok(!ways(m).some((start) => start?.run?.includes('serve:app')))
  })
})
