import { execFile, spawn } from 'child_process'
import { existsSync } from 'fs'
import { mkdir, unlink } from 'fs/promises'
import { join } from 'path'
import { promisify } from 'util'
import { withLock } from '../lock'
import { download, systemProxy } from '../network'
import { runtimeDir, tmpDir } from '../paths'
import { PRODUCT } from '../types'
import { fetchFile } from './download'
import type { BranchLog } from '../logger'

/**
 * What a native build may need on this computer. Never done by itself: the tester asks for it from
 * a failure that needs it. Visual Studio Build Tools is a system install (administrator rights,
 * several GB) through Microsoft's own installer; Rust goes in the store; long paths are a Windows
 * setting (administrator rights) — MSBuild stops at 260 characters without it, deep in pnpm's tree.
 */
export type Fix = 'build-tools' | 'rust' | 'long-paths'

export const FIXES: readonly Fix[] = ['build-tools', 'rust', 'long-paths']

const execFileAsync = promisify(execFile)

/** C++, and what stretchly (ATL) and marktext (Spectre-mitigated libraries) failed without. */
const VS_COMPONENTS = [
  'Microsoft.VisualStudio.Workload.VCTools',
  'Microsoft.VisualStudio.Component.VC.ATL',
  'Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre',
  'Microsoft.VisualStudio.Component.VC.ATL.Spectre'
]
/**
 * node-gyp before 9 only knows Windows 10 SDKs: with Build Tools 2022's Windows 11 SDK alone it says "missing
 * any Windows SDK" (MIDI2.0Workbench, node-sass in svelte-electron-boilerplate). Not part of `msvsVersion`'s
 * check, which picks the installation for ATL. 19041, not 20348: Microsoft's component list still names
 * 20348, but Build Tools 17.14 has none ("Cannot find package … in product graph", 2026-12-07).
 */
const WINDOWS10_SDK = 'Microsoft.VisualStudio.Component.Windows10SDK.19041'
/** Visual Studio 2022: the version node-gyp and Python's setuptools all know. */
const VS_BOOTSTRAPPER = 'https://aka.ms/vs/17/release/vs_BuildTools.exe'

const rustupHome = (): string => runtimeDir('rust', 'rustup')
const cargoHome = (): string => runtimeDir('rust', 'cargo')
const cargoBin = (): string => join(cargoHome(), 'bin')

function rustTarget(): string | undefined {
  const arch = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : undefined
  if (!arch) return undefined
  if (process.platform === 'win32') return `${arch}-pc-windows-msvc`
  if (process.platform === 'darwin') return `${arch}-apple-darwin`
  if (process.platform === 'linux') return `${arch}-unknown-linux-gnu`
  return undefined
}

const VC_TOOLS = 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64'

/** A property of the Visual Studio installations vswhere finds for these arguments. */
async function vswhere(args: string[], property = 'installationPath'): Promise<string[]> {
  const exe = join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  if (!existsSync(exe)) return []
  const { stdout } = await execFileAsync(exe, [...args, '-property', property], { windowsHide: true })
  return stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
}

/**
 * Where a C++ compiler is installed: vswhere on Windows, the command-line tools on macOS. `full`
 * asks for every component of `VS_COMPONENTS` in one installation — a C++ compiler without ATL
 * still failed stretchly.
 */
export async function hasBuildTools(full = false): Promise<boolean> {
  try {
    if (process.platform === 'win32') {
      const components = full ? [VC_TOOLS, ...VS_COMPONENTS.slice(1), WINDOWS10_SDK] : [VC_TOOLS]
      return (await vswhere(['-products', '*', '-requires', ...components])).length > 0
    }
    if (process.platform === 'darwin') {
      await execFileAsync('xcode-select', ['-p'])
      return true
    }
    await execFileAsync('cc', ['--version'])
    return true
  } catch {
    return false
  }
}

/**
 * The Visual Studio node-gyp should build with, as `npm_config_msvs_version`: it takes the newest
 * one, which may lack what `installBuildTools` completed in 2022 (ATL) — measured with Build Tools
 * 2022 completed and Build Tools 18 beside it.
 */
export async function msvsVersion(): Promise<string | undefined> {
  if (process.platform !== 'win32' || process.env.npm_config_msvs_version) return undefined
  const version = (args: string[]): Promise<string[]> => vswhere(['-products', '*', ...args], 'catalog_productLineVersion').catch(() => [])
  const [complete] = await version(['-requires', VC_TOOLS, ...VS_COMPONENTS.slice(1)])
  const [newest] = await version(['-requires', VC_TOOLS, '-latest'])
  return complete && complete !== newest ? complete : undefined
}

/** Rust from the store, for the commands of every branch, once the tester installed it. */
export function cachedRust(): { pathDir: string; env: Record<string, string> } | undefined {
  const cargo = join(cargoBin(), process.platform === 'win32' ? 'cargo.exe' : 'cargo')
  if (!existsSync(cargo)) return undefined
  return { pathDir: cargoBin(), env: { RUSTUP_HOME: rustupHome(), CARGO_HOME: cargoHome() } }
}

/**
 * Installs what the tester asked for. Returns what to tell them next. Rust on Windows links with
 * Microsoft's linker: Build Tools come first when they are missing.
 */
export function applyFix(fix: Fix, log: BranchLog): Promise<string> {
  return withLock('compilers', async () => {
    if (fix === 'long-paths') return enableLongPaths(log)
    if (fix === 'build-tools' || (process.platform === 'win32' && !(await hasBuildTools()))) {
      const note = await installBuildTools(log)
      if (fix === 'build-tools' || process.platform !== 'win32') return note
    }
    await installRust(log)
    return 'Rust is installed. Start the branch again.'
  })
}

async function installBuildTools(log: BranchLog): Promise<string> {
  if (await hasBuildTools(true)) {
    log.line('[compilers] build tools already installed')
    return 'The build tools are already installed. Start the branch again.'
  }
  if (process.platform === 'darwin') {
    log.line('$ xcode-select --install')
    await execFileAsync('xcode-select', ['--install']).catch(() => undefined)
    return "Finish the installation in Apple's window, then start the branch again."
  }
  if (process.platform !== 'win32') {
    throw new Error('Install a C compiler with the package manager of the system (build-essential on Debian and Ubuntu), then start again.')
  }

  await mkdir(tmpDir(), { recursive: true })
  const installer = join(tmpDir(), `${Date.now()}-vs_BuildTools.exe`)
  try {
    log.line(`[compilers] downloading ${VS_BOOTSTRAPPER}`)
    await download(VS_BOOTSTRAPPER, installer, {
      headers: { 'User-Agent': PRODUCT.name.toLowerCase() },
      accept: (res) => {
        if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}) — ${VS_BOOTSTRAPPER}`)
      }
    })
    // Build Tools 2022 already there, short of a component: that installation is completed.
    const [existing] = await vswhere(['-products', 'Microsoft.VisualStudio.Product.BuildTools', '-version', '[17.0,18.0)'])
    if (existing) log.line(`[compilers] completing the installation in ${existing}`)
    const args = [
      ...(existing ? ['modify', '--installPath', `"${existing}"`] : []),
      '--passive', '--wait', '--norestart', '--nocache',
      ...[...VS_COMPONENTS, WINDOWS10_SDK].flatMap((id) => ['--add', id]),
      '--includeRecommended'
    ]
    log.line('[compilers] checking the signature, then starting the installer, which asks for administrator rights')
    // Microsoft publishes no digest for its bootstrapper: its signature is checked instead.
    const code = await elevated(installer, args.join(' '), false, true)
    if (code === UNSIGNED) throw new Error('The downloaded installer is not signed by Microsoft — it was not run.')
    if (code === REFUSED) throw new Error('The installation was refused in the Windows prompt.')
    log.line(`[compilers] the installer ended with code ${code}`)
    if (code === '1602') throw new Error('The installation was cancelled.')
    if (code !== '0' && code !== '3010') throw new Error(`The Visual Studio installer failed (code ${code}). Its log is in %TEMP%, named dd_*.log.`)
    // A component it does not know makes it skip the whole change, and still end with 0.
    if (!(await hasBuildTools(true))) {
      throw new Error('The Visual Studio installer ended without installing every component. Its log is in %TEMP%, named dd_installer_*.log.')
    }
    return code === '3010'
      ? 'The build tools are installed. Restart the computer, then start the branch again.'
      : 'The build tools are installed. Start the branch again.'
  } finally {
    await unlink(installer).catch(() => undefined)
  }
}

async function enableLongPaths(log: BranchLog): Promise<string> {
  if (process.platform !== 'win32') throw new Error('Long paths are a Windows setting.')
  const args = 'add HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem /v LongPathsEnabled /t REG_DWORD /d 1 /f'
  log.line(`[compilers] reg ${args} — as administrator`)
  const code = await elevated(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe'), args, true)
  if (code === REFUSED) throw new Error('The change was refused in the Windows prompt.')
  if (code !== '0') throw new Error(`Windows refused the change (code ${code}).`)
  return 'Long paths are enabled. Start the branch again.'
}

const REFUSED = 'refused'
const UNSIGNED = 'unsigned'

/**
 * Runs a program as administrator and gives its exit code, or `REFUSED` when the tester says no
 * in the Windows prompt. Start-Process only says so in the system's language ("L'opération a été
 * annulée"); .NET gives the error code, 1223.
 *
 * `microsoft`: the file must carry a valid Microsoft signature, or `UNSIGNED` is answered. It is held
 * open sharing reads only, from before the check until the program ends: a process of the tester's
 * account (a branch's code) can neither replace nor rename it in between. One already holding it open
 * for writing makes the open fail.
 */
function elevated(file: string, args: string, hidden = false, microsoft = false): Promise<string> {
  return powershell(
    [
      "$h = if ($env:TMD_MICROSOFT) { [IO.File]::Open($env:TMD_FILE, 'Open', 'Read', 'Read') }",
      'try {',
      'if ($h) { $s = Get-AuthenticodeSignature -LiteralPath $env:TMD_FILE',
      `if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch '\\bO=Microsoft Corporation\\b') { '${UNSIGNED}'; exit } }`,
      '$i = New-Object Diagnostics.ProcessStartInfo $env:TMD_FILE, $env:TMD_ARGS',
      "$i.Verb = 'runas'; $i.UseShellExecute = $true",
      "if ($env:TMD_HIDDEN) { $i.WindowStyle = 'Hidden' }",
      `try { $p = [Diagnostics.Process]::Start($i) } catch { $e = $_.Exception; while ($e) { if ($e.NativeErrorCode -eq 1223) { '${REFUSED}'; exit }; $e = $e.InnerException }; throw }`,
      '$p.WaitForExit(); $p.ExitCode',
      '} finally { if ($h) { $h.Close() } }'
    ].join('\n'),
    { TMD_FILE: file, TMD_ARGS: args, TMD_HIDDEN: hidden ? '1' : '', TMD_MICROSOFT: microsoft ? '1' : '' }
  )
}

/** Paths and arguments go through variables: nothing of theirs is parsed as PowerShell. */
async function powershell(script: string, env: Record<string, string>): Promise<string> {
  const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const { stdout } = await execFileAsync(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, ...env },
    windowsHide: true
  })
  return stdout.trim()
}

async function installRust(log: BranchLog): Promise<void> {
  if (cachedRust()) {
    log.line('[compilers] Rust already installed')
    return
  }
  const target = rustTarget()
  if (!target) throw new Error(`Rust has no installer for ${process.platform} ${process.arch}.`)
  const exe = process.platform === 'win32' ? '.exe' : ''
  const url = `https://static.rust-lang.org/rustup/dist/${target}/rustup-init${exe}`
  const init = join(runtimeDir('rust', 'init'), `rustup-init${exe}`)
  await fetchFile({ url, dest: init, checksum: { url: `${url}.sha256` }, log })

  const proxy = await systemProxy()
  const env = {
    ...process.env,
    RUSTUP_HOME: rustupHome(),
    CARGO_HOME: cargoHome(),
    ...(proxy && !process.env.HTTPS_PROXY ? { HTTPS_PROXY: proxy } : {})
  }
  const args = ['-y', '--no-modify-path', '--profile', 'minimal', '--default-toolchain', 'stable']
  log.line(`$ rustup-init ${args.join(' ')}`)
  await new Promise<void>((resolve, reject) => {
    const child = spawn(init, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const write = (data: Buffer): void => {
      for (const line of data.toString('utf8').split(/\r?\n/)) if (line.trim()) log.line(line)
    }
    child.stdout.on('data', write)
    child.stderr.on('data', write)
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`The Rust installer failed (exit code ${code}).`))))
  })
}
