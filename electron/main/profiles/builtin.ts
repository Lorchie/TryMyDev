import { cudaIndex, ROCM_INDEX } from '../machine'
import type { Manifest } from '../types'

/**
 * Profiles shipped with the application, for projects whose maintainers have not
 * written a manifest yet. They are ordinary manifests — nothing here is special
 * cased anywhere else in the code. Built when asked for: the torch build they install
 * depends on the GPU of the machine.
 */
const PROFILES: Record<string, () => Manifest> = {
  'lightningpixel/modly': () => ({
    name: 'Modly',
    repo: 'lightningpixel/modly',
    // Python 3.11: the version of the standalone Python Modly ships.
    runtime: { node: '22', python: '3.11' },
    install: [
      { run: 'npm install --dangerously-allow-all-scripts' },
      // Ships its own standalone Python; the script is a no-op once the copy exists.
      { run: 'node scripts/download-python-embed.js' },
      // What Modly's first-run screen installs, here once per requirements file. pip
      // itself too: extensions install their packages with `python -m pip`.
      { run: 'pip install pip -r api/requirements.txt' }
    ],
    build: [{ run: 'npm run build' }],
    start: { mode: 'electron' },
    share: [{ path: 'resources/python-embed' }],
    // Modly's first-run screen rewrites every data folder at once, then runs
    // `venv --clear` in the one it was given — Documents\Modly by default, which is where
    // an installed Modly keeps its own environment. A branch never shows that screen:
    // its settings point at its own folders, and the marker says setup is done.
    // Each folder is TryMyDev's own or the installed Modly's — where its settings say, else where
    // its first-run screen puts it — and the tester switches between them.
    folders: [
      {
        // The installed Modly's by default: each extension brings a torch environment, 50 GB for
        // some, so a set per TryMyDev fills the disk. TryMyDev's own is the short folder: an
        // extension's venv goes 214 characters deep, and Python on Windows stops at 260.
        id: 'extensions',
        label: 'Extensions',
        own: '{short}/ext',
        installed: { file: '{appData}/Modly/settings.json', key: 'extensionsDir', usual: '{documents}/Modly/extensions' },
        use: 'installed'
      },
      // Generations and workflows are TryMyDev's by default, apart from an installed Modly's: a
      // branch changing their format must not reach them.
      {
        id: 'workspace',
        label: 'Workspace',
        own: '{shared}/workspace',
        installed: { file: '{appData}/Modly/settings.json', key: 'workspaceDir', usual: '{documents}/Modly/workspace' },
        use: 'own'
      },
      {
        id: 'workflows',
        label: 'Workflows',
        own: '{shared}/workflows',
        installed: { file: '{appData}/Modly/settings.json', key: 'workflowsDir', usual: '{documents}/Modly/workflows' },
        use: 'own'
      }
    ],
    seed: [
      {
        path: 'settings.json',
        json: {
          // Models are only read or downloaded into: an installed Modly's library is reused.
          modelsDir: '{documents}/Modly/models',
          dependenciesDir: '{data}/dependencies'
        }
      },
      // At every start, so a folder chosen later reaches branches created before.
      {
        path: 'settings.json',
        json: {
          extensionsDir: '{folder:extensions}',
          workspaceDir: '{folder:workspace}',
          workflowsDir: '{folder:workflows}'
        },
        merge: true
      },
      { path: 'dependencies/venv', link: '{venv}' },
      // version is SETUP_VERSION in Modly's electron/main/python-setup.ts.
      {
        path: 'python_setup.json',
        json: { version: 3, requirementsHash: '{sha256:api/requirements.txt}' },
        always: true
      }
    ],
    cacheKeys: { node: ['package-lock.json'], python: ['api/requirements.txt'] },
    source: 'builtin'
  }),

  // Moved from comfyanonymous/ComfyUI; GitHub redirects the old address, so both
  // resolve to this upstream.
  'comfy-org/comfyui': () => ({
    name: 'ComfyUI',
    repo: 'Comfy-Org/ComfyUI',
    // The version ComfyUI's own portable build ships.
    runtime: { python: '3.13' },
    install: [
      // ComfyUI's own instructions: torch from the PyTorch index of the GPU first — on
      // Windows PyPI only carries CPU builds — then the rest. That index alone: compared with
      // PyPI, a CPU torch published there first won (2.15.0 over 2.14.1+cu130).
      {
        run: `pip install torch torchvision torchaudio --index-url ${cudaIndex()}`,
        when: { gpu: 'nvidia' }
      },
      {
        run: `pip install torch torchvision torchaudio --index-url ${ROCM_INDEX}`,
        when: { gpu: 'amd', platform: 'linux' }
      },
      { run: 'pip install -r requirements.txt' }
    ],
    // Without a GPU build of torch, ComfyUI only starts in CPU mode.
    start: [
      { mode: 'web', run: 'python main.py --port {port}', port: 8188, when: { gpu: 'nvidia' } },
      { mode: 'web', run: 'python main.py --port {port}', port: 8188, when: { gpu: 'amd', platform: 'linux' } },
      { mode: 'web', run: 'python main.py --cpu --port {port}', port: 8188 }
    ],
    // Model libraries are tens of gigabytes and belong to the application, not to
    // one branch of it.
    share: [{ path: 'models' }, { path: 'output' }],
    cacheKeys: { python: ['requirements.txt'] },
    source: 'builtin'
  }),

  // Formerly text-generation-webui. Its requirements live in requirements/full/, one file per GPU;
  // one_click.py pins Python and torch, and its CUDA wheels (xformers, exllamav3) are cu128 builds.
  'oobabooga/textgen': () => ({
    name: 'text-generation-webui',
    repo: 'oobabooga/textgen',
    runtime: { python: '3.13' },
    install: [
      {
        run: 'pip install torch==2.9.0 --index-url https://download.pytorch.org/whl/cu128 --extra-index-url https://pypi.org/simple/',
        when: { gpu: 'nvidia' }
      },
      { run: 'pip install -r requirements/full/requirements.txt', when: { gpu: 'nvidia' } },
      // Its ROCm torch is a Linux-only wheel for one Python: an AMD card runs it on the CPU here.
      ...(['amd', 'none'] as const).flatMap((gpu) => [
        {
          run: 'pip install torch==2.9.0 --index-url https://download.pytorch.org/whl/cpu --extra-index-url https://pypi.org/simple/',
          when: { gpu }
        },
        { run: 'pip install -r requirements/full/requirements_cpu_only.txt', when: { gpu } }
      ])
    ],
    start: [
      { mode: 'web', run: 'python server.py --listen-port {port}', port: 7860, when: { gpu: 'nvidia' } },
      { mode: 'web', run: 'python server.py --cpu --listen-port {port}', port: 7860 }
    ],
    share: [{ path: 'user_data/models' }],
    cacheKeys: { python: ['requirements/full/requirements.txt', 'requirements/full/requirements_cpu_only.txt'] },
    source: 'builtin'
  }),

  // launch.py installs what is left (CLIP, its repositories) at every start, as webui.bat does — with
  // `python -m pip`, which a venv made by uv lacks: pip is installed into it.
  'automatic1111/stable-diffusion-webui': () => ({
    name: 'Stable Diffusion web UI',
    repo: 'AUTOMATIC1111/stable-diffusion-webui',
    // Its pinned tokenizers 0.13 has wheels up to Python 3.10 only, and builds with an old Rust elsewhere.
    runtime: { python: '3.10' },
    // Stability-AI/stablediffusion is gone from GitHub; the project's own dev branch clones this mirror.
    env: { STABLE_DIFFUSION_REPO: 'https://github.com/w-e-w/stablediffusion.git' },
    install: [
      // launch.py would install torch 2.1, built before current GPUs (Blackwell): the machine's build
      // instead, resolved with the requirements — apart, their pins replaced it with PyPI's CPU build.
      {
        // The PyTorch index first, PyPI only for what it lacks (setuptools==69.5.1): the best version
        // across both took a CPU torch PyPI published before the CUDA builds.
        run: `pip install -r requirements_versions.txt pip wheel torch torchvision --extra-index-url ${cudaIndex()} --index-strategy unsafe-first-match`,
        when: { gpu: 'nvidia' }
      },
      { run: 'pip install -r requirements_versions.txt pip wheel', when: { gpu: 'amd' } },
      { run: 'pip install -r requirements_versions.txt pip wheel', when: { gpu: 'none' } },
      // Their setup.py imports pkg_resources, which the newest setuptools — the one an isolated build
      // takes — no longer has: built with the pinned one instead, launch.py then finds them installed.
      // pip itself, not uv: uv refuses open_clip's archive, which holds a file twice.
      {
        run:
          'python -m pip install https://github.com/openai/CLIP/archive/d50d76daa670286dd6cacf3bcd80b5e4823fc8e1.zip ' +
          'https://github.com/mlfoundations/open_clip/archive/bb6e834e9c70d9c27d0dc3ecedeebeaeb1ffad6b.zip --no-build-isolation'
      }
    ],
    // No model is downloaded at start (4 GB): the tester picks one.
    start: [
      { mode: 'web', run: 'python launch.py --port {port} --no-download-sd-model', port: 7860, when: { gpu: 'nvidia' } },
      {
        mode: 'web',
        run: 'python launch.py --port {port} --no-download-sd-model --skip-torch-cuda-test --use-cpu all --no-half',
        port: 7860
      }
    ],
    share: [{ path: 'models' }, { path: 'outputs' }],
    cacheKeys: { python: ['requirements_versions.txt'] },
    source: 'builtin'
  }),

  // Since 2026-11, RVC-Boss/GPT-SoVITS is a fork of this one: both resolve to it.
  'bilibili/gpt-sovits': () => ({
    name: 'GPT-SoVITS',
    repo: 'bilibili/GPT-SoVITS',
    runtime: { python: '3.11' },
    install: [
      { run: `pip install torch torchaudio torchcodec --index-url ${cudaIndex()}`, when: { gpu: 'nvidia' } },
      // What install.ps1 runs, in its order.
      { run: 'pip install -r extra-req.txt --no-deps' },
      // gradio 4 calls Starlette's TemplateResponse the way Starlette 1.0 removed: every page
      // answers 500, and gradio stops with "localhost is not accessible".
      { run: 'pip install -r requirements.txt starlette<1' }
    ],
    start: { mode: 'web', run: 'python webui.py' },
    cacheKeys: { python: ['requirements.txt', 'extra-req.txt'] },
    source: 'builtin'
  }),

  // What detection finds, apart from Pandoc: its Forge config downloads it at every start through
  // `bash.exe` — on Windows without Git Bash, System32's WSL launcher, which fails. Pandoc only exports.
  'zettlr/zettlr': () => ({
    name: 'Zettlr',
    repo: 'Zettlr/Zettlr',
    install: [{ run: 'yarn install' }],
    start: { mode: 'command', run: 'yarn start' },
    env: { BUNDLE_PANDOC: '0' },
    cacheKeys: { node: ['yarn.lock'] },
    source: 'builtin'
  }),

  // Element Desktop joined the monorepo (`apps/desktop`): detection started it, and it stops without a
  // packaged web application ("Failed to find webapp path"). The web application is what this repository is,
  // started without Nx: an input of its `start` runs `find … | LC_ALL=C sort`, which cmd.exe answers in the
  // OEM code page, and Nx's hasher stops on the bytes ("invalid utf-8 sequence"). The packages it watches are
  // built once instead.
  'element-hq/element-web': () => ({
    name: 'Element',
    repo: 'element-hq/element-web',
    runtime: { node: '22' },
    install: [{ run: 'pnpm install' }],
    build: ['shared-utils', 'module-api', 'shared-components'].map((name) => ({
      run: 'pnpm exec vite build',
      cwd: `packages/${name}`
    })),
    start: {
      mode: 'web',
      run: 'pnpm exec webpack-dev-server --output-path webapp --output-filename=bundles/_dev_/[name].js --output-chunk-filename=bundles/_dev_/[name].js --mode development --port {port}',
      port: 8080,
      cwd: 'apps/web'
    },
    cacheKeys: { node: ['pnpm-lock.yaml'] },
    source: 'builtin'
  })
}

/** Every profile, keyed by its upstream repository in lowercase. */
export function builtinProfiles(): Record<string, Manifest> {
  return Object.fromEntries(Object.entries(PROFILES).map(([repo, profile]) => [repo, profile()]))
}

/** `repo` is the upstream `owner/repo`, so forks of a known project get its profile. */
export function builtinFor(repo: string): Manifest | undefined {
  return PROFILES[repo.toLowerCase()]?.()
}
