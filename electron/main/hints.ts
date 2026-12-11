import type { Fix } from './runtimes/compilers'

/**
 * Who can do something about a failure: the tester, on their own computer — a full disk, the
 * network, a driver — or the developer, in the project.
 */
export type Remedy = 'tester' | 'developer'

/** Failures seen often enough to tell the tester what to do about them. First match wins. */
const HINTS: { who: Remedy; pattern: RegExp; hint: (match: RegExpMatchArray) => string; fix?: Fix }[] = [
  {
    who: 'developer',
    pattern: /fatal: not a git repository/,
    hint: () =>
      'A script of the project calls git, but TryMyDev fetches the sources as an archive, without ' +
      'their history. The developer can make that script work outside a git clone.'
  },
  {
    who: 'developer',
    pattern: /Torch not compiled with CUDA enabled/,
    hint: () =>
      'PyTorch was installed without GPU support. The manifest should install torch from the ' +
      'PyTorch index of the GPU before the other requirements — or start the application in ' +
      'CPU mode, if it has one.'
  },
  {
    who: 'tester',
    pattern: /no kernel image is available for execution on the device|is not compatible with the current PyTorch installation/,
    hint: () =>
      'This build of PyTorch does not support this GPU. TryMyDev picks the build from the NVIDIA driver: ' +
      'updating the driver (580 or later) and starting again installs a matching one — or start ' +
      'the application in CPU mode, if it has one.'
  },
  {
    who: 'tester',
    pattern: /No CUDA GPUs are available|Found no NVIDIA driver|CUDA driver version is insufficient/,
    hint: () =>
      'No usable NVIDIA GPU or driver was found. Update the NVIDIA driver, or start the ' +
      'application in CPU mode if it has one.'
  },
  {
    who: 'developer',
    pattern: /Project is incompatible with this version of Expo Go|SDK version .* is not supported|Expo Go .* does not support/i,
    hint: () =>
      'The Expo Go app on the phone runs another Expo SDK than the project. Expo Go only carries the latest ' +
      'SDK: the developer can upgrade the project, or ship a development build instead.'
  },
  {
    who: 'developer',
    pattern: /Unsupported class file major version|requires Java \d+|Android Gradle plugin requires Java (\d+)/,
    hint: (m) =>
      `The build needs another Java version${m[1] ? ` (${m[1]})` : ''}. The manifest picks it with "runtime": { "java": "${m[1] ?? '21'}" }.`
  },
  {
    who: 'developer',
    pattern: /SDK location not found|ANDROID_HOME|licen[cs]es? for the following SDK packages have not been accepted/i,
    hint: () =>
      'Gradle did not find the Android SDK TryMyDev prepared. Starting again prepares it; if it persists, ' +
      'a local.properties file in the project may point at the developer\'s own SDK — remove its sdk.dir line.'
  },
  {
    // aapt2 says "Universal C Runtime"; the real cause is its own path, past 260 characters.
    who: 'tester',
    pattern: /AAPT2 .*Daemon startup failed|CreateProcess error=206/,
    hint: () =>
      'A tool of the Android build could not start, most often because its path is longer than Windows allows ' +
      '(260 characters) — a long user name, or a data folder moved deep. Enabling long paths in Windows ' +
      '(LongPathsEnabled) removes the limit.'
  },
  {
    who: 'tester',
    pattern: /no devices\/emulators found|device offline|device '.*' not found/i,
    hint: () =>
      'The device was disconnected. Plug the phone back in (with a cable that carries data), unlock it, and start again.'
  },
  {
    who: 'tester',
    pattern: /EADDRINUSE|address already in use|Only one usage of each socket address/i,
    hint: () =>
      'The port is already taken, often by another copy of the application. Stop it, or let ' +
      'the manifest use {port} so that every run gets a free one.'
  },
  {
    // cl.exe stops at 260 characters whether long paths are enabled or not: it cannot write its object file
    // and names it ''. Measured on marktext's `ced` (269 characters) — enabling long paths did not help.
    who: 'developer',
    pattern: /error C1083:[^\n]*'' ?: Invalid argument/,
    hint: () =>
      "A native dependency's build goes deeper than Microsoft's C++ compiler can reach (260 characters, " +
      'whatever the Windows setting). Nothing on this computer changes that: the dependency or its build folder must be shorter.'
  },
  {
    // Before native builds: MSBuild's own message comes with gyp's, and says it in the system's
    // language ("moins de 260 caractères"). Or it only says CL.exe's folder is missing (marktext's pnpm
    // tree): .NET names that exception in English whatever the language.
    who: 'tester',
    pattern:
      /ENAMETOOLONG|path too long|The filename or extension is too long|max path limit|\b(less than|moins de|weniger als|menos de) 260\b|MSB6003[^\n]*System\.IO\.(DirectoryNotFound|PathTooLong)Exception/i,
    hint: () =>
      'A path is longer than Windows allows by default (260 characters). "Enable long paths" ' +
      'removes the limit (administrator rights) — then start again.',
    fix: 'long-paths'
  },
  {
    who: 'tester',
    pattern: /can't find Rust compiler|rustc[^\n]* not found|cargo[^\n]* not found|Cargo, the Rust package manager, is not installed/i,
    hint: () =>
      'A dependency is written in Rust and has to be compiled on this computer. "Install Rust" puts ' +
      "it in TryMyDev's own folder (about 500 MB; on Windows, Microsoft's build tools too), or install it " +
      'from https://rustup.rs — then start again.',
    fix: 'rust'
  },
  {
    who: 'tester',
    pattern:
      /gyp ERR!|missing any Windows SDK|MSBuild|Microsoft Visual C\+\+ [\d.]+ or greater is required|Unable to find a compatible Visual Studio installation|xcrun: error/,
    hint: () =>
      'A dependency compiles native code, which needs build tools installed on this computer. ' +
      `"Install build tools" runs Microsoft's Visual Studio Build Tools installer (administrator rights, ` +
      `about 7 GB; on macOS, Apple's command-line tools), or get them from ` +
      'https://visualstudio.microsoft.com/visual-cpp-build-tools/ with "Desktop development with C++" — then start again.',
    fix: 'build-tools'
  },
  {
    who: 'tester',
    pattern: /ENOSPC|No space left on device|not enough space on the disk/i,
    hint: () => 'The disk is full. Storage shows what TryMyDev can remove.'
  },
  {
    who: 'tester',
    pattern: /EBUSY|resource busy or locked|being used by another process/i,
    hint: () =>
      'A file is held by another program — often a copy of the application still running. ' +
      'Close it and try again.'
  },
  {
    who: 'tester',
    pattern: /blocked by group policy|blocked by your system administrator|Smart App Control|spawn \S+ (EACCES|UNKNOWN)/i,
    hint: () =>
      'Windows refused to start a program TryMyDev downloaded. A company policy (AppLocker, Smart App ' +
      'Control) or an antivirus does that for programs in AppData: an administrator can allow the ' +
      'TryMyDev data folder.'
  },
  {
    who: 'developer',
    pattern: /invalid load key, 'v'|version https:\/\/git-lfs\.github\.com\/spec/,
    hint: () =>
      'A file stored with Git LFS arrived as a pointer: GitHub archives do not include LFS content. ' +
      'The developer has to publish those files another way, such as a download at install time.'
  },
  {
    who: 'developer',
    pattern: /exit code 9009|is not recognized as an internal or external command|spawn \S+ ENOENT/,
    hint: () =>
      'A program the manifest runs is not on this computer. TryMyDev provides node, npm, npx, python, ' +
      'pip and uv; anything else — git, cmake, a compiler — must be installed by the tester.'
  },
  {
    who: 'developer',
    pattern: /ModuleNotFoundError: No module named '([^']+)'/,
    hint: (m) => `The Python module "${m[1]}" is missing: the requirements the manifest installs do not include it.`
  },
  {
    who: 'developer',
    pattern: /Cannot find module '([^']+)'/,
    hint: (m) => `The Node module "${m[1]}" is missing: the install or build steps did not produce it.`
  },
  {
    who: 'tester',
    pattern:
      /unable to get local issuer certificate|self[- ]signed certificate in certificate chain|UNABLE_TO_VERIFY_LEAF_SIGNATURE|invalid peer certificate|CERTIFICATE_VERIFY_FAILED|ERR_CERT_AUTHORITY_INVALID/i,
    hint: () =>
      'A download was refused over a certificate the tools do not know — usually a company network ' +
      'inspecting encrypted traffic. npm already trusts the certificates of the system; for uv, set ' +
      'UV_SYSTEM_CERTS=true in your environment and restart TryMyDev.'
  },
  {
    who: 'tester',
    pattern: /ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|getaddrinfo|ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|connection was dropped/,
    hint: () => 'A download failed on the network. Check the connection — or a proxy — and try again.'
  }
]

function known(text: string): { who: Remedy; hint: string; fix?: Fix } | undefined {
  for (const { who, pattern, hint, fix } of HINTS) {
    const match = text.match(pattern)
    if (match) return { who, hint: hint(match), fix }
  }
  return undefined
}

export function hintFor(text: string): string | undefined {
  return known(text)?.hint
}

/** What failed, in the words of a tester who does not read logs, by step. */
const FAILED: Record<string, string> = {
  resolve: 'TryMyDev could not reach the sources of this branch.',
  download: 'TryMyDev could not download the sources of this branch.',
  manifest: 'TryMyDev does not know how to install and start this project.',
  runtime: 'A tool this project needs could not be prepared.',
  install: "The project's dependencies could not be installed.",
  build: 'The project could not be built.',
  launch: 'The application could not be started.',
  running: 'The application stopped unexpectedly.'
}

export interface Explanation {
  /** One sentence for the tester: what failed, and who can fix it. */
  summary: string
  hint?: string
  /** Nothing to do on this computer: the report goes to the developer. */
  forDeveloper: boolean
  /** What TryMyDev can do about it for the tester, when they click it. */
  fix?: Fix
}

/** Linux has no installer TryMyDev can run; long paths are a Windows setting. */
function offered(fix: Fix | undefined): Fix | undefined {
  if (fix === 'build-tools' && process.platform === 'linux') return undefined
  if (fix === 'long-paths' && process.platform !== 'win32') return undefined
  return fix
}

/**
 * A failure as a tester reads it. A cause seen before says who can fix it; anything else past
 * the sources is the project's, and its report goes to the developer.
 */
export function explain(step: string, text: string): Explanation {
  const failed = FAILED[step] ?? 'The start failed.'
  const cause = known(text)
  if (cause?.who === 'tester') {
    const fix = offered(cause.fix)
    return { summary: `${failed} Something on this computer is in the way — see what you can do below.`, hint: cause.hint, forDeveloper: false, fix }
  }
  if (!cause && (step === 'resolve' || step === 'download')) {
    return {
      summary: `${failed} Check the address and the connection, then try again; if it keeps failing, send this report to the developer.`,
      forDeveloper: true
    }
  }
  return { summary: `${failed} Nothing on this computer can fix it: send this report to the developer.`, hint: cause?.hint, forDeveloper: true }
}

/** The tail an error pop-up shows: long lines cut, so the part that matters stays readable. */
export function tidyTail(tail: string, width = 300): string {
  return tail
    .split('\n')
    .map((line) => (line.length > width ? `${line.slice(0, width)} …` : line))
    .join('\n')
}
