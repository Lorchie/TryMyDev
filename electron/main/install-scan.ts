import { lstat, readFile, realpath } from 'fs/promises'
import { isAbsolute, join, posix, relative } from 'path'
import { INSIDE } from './detect/files'
import { filesRun, installFiles, scriptsRun } from './install-changes'
import type { BranchLog } from './logger'
import type { SuspiciousCode } from './types'

/** Larger than any hand-written install script: a bundled tool (yarn's release) is not read. */
const FILE_MAX = 1024 * 1024
const FILES_MAX = 300
const FINDINGS_MAX = 20
/** How far a call is looked into for what it decodes, and how far `curl` is followed to a pipe. */
const WINDOW = 300

/** Files holding code among the install files; lockfiles and requirements are OSV-Scanner's. */
const CODE = /(?:\.(?:[mc]?[jt]s|py|gyp|sh|ps1|bat|cmd|patch|diff)|^\.pnpmfile\.cjs)$/

interface Rule {
  label: string
  find: (text: string) => number | undefined
}

const firstMatch = (pattern: RegExp) => (text: string) => {
  const m = pattern.exec(text)
  return m ? m.index : undefined
}

/** A call whose first characters decode something: `eval(atob(…))`, `exec(base64.b64decode(…))`. */
const RUNS = /\b(?:eval|exec|execSync|Function|os\.system|subprocess\.\w+|child_process\.\w+)\s*\(/g
const DECODES = /atob\(|b64decode|fromCharCode|unhexlify|decompress\(|inflateSync|gunzipSync|marshal\.loads|['"](?:base64|hex)['"]/

function decodeAndRun(text: string): number | undefined {
  RUNS.lastIndex = 0
  for (let m = RUNS.exec(text); m; m = RUNS.exec(text)) {
    const window = text.slice(m.index, m.index + WINDOW).split('\n')[0]
    if (DECODES.test(window)) return m.index
  }
  return undefined
}

/** `_0x1a2b` names by the dozen, or a long run of `\x..` escapes: what obfuscators write. */
function obfuscated(text: string): number | undefined {
  const names = text.match(/\b_0x[0-9a-f]{4,6}\b/g)
  if (names && names.length >= 20) return text.indexOf(names[0])
  // Greedy and global: each run is consumed once, never retried from inside.
  const escapes = /(?:\\x[0-9a-fA-F]{2})+/g
  for (let m = escapes.exec(text); m; m = escapes.exec(text)) if (m[0].length >= 400) return m.index
  return firstMatch(/fromCharCode\((?:\s*\d{1,3}\s*,){50}/)(text)
}

/**
 * GuardDog's source-code rules that hold as plain patterns, applied to what the approved commands run only.
 * None proves anything: a project's own installer may download a tool and run it. Each pattern starts at a
 * literal and looks a bounded distance ahead, so a stranger's file cannot make it backtrack.
 */
export const RULES: Rule[] = [
  {
    label: 'Downloads something and runs it',
    find: firstMatch(
      new RegExp(
        [
          `\\b(?:curl|wget)\\b[^\\n|]{0,${WINDOW}}\\|\\s*(?:sudo\\s+)?(?:ba|z|da)?sh\\b`,
          `\\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\\b[^\\n|]{0,${WINDOW}}\\|\\s*(?:iex|Invoke-Expression)\\b`,
          `\\b(?:iex|Invoke-Expression)\\b[^\\n]{0,80}DownloadString`,
          `\\b(?:exec|eval)\\s*\\(\\s*(?:urllib\\.request\\.urlopen|urlopen|requests\\.get)\\s*\\(`
        ].join('|'),
        'i'
      )
    )
  },
  { label: 'Decodes hidden code and runs it', find: decodeAndRun },
  {
    label: 'Reads secrets: SSH keys, cloud or browser credentials, wallets, every environment variable',
    find: firstMatch(
      /\.ssh[\\/]+id_|\.aws[\\/]+credentials|\.git-credentials|\.docker[\\/]+config\.json|\.config[\\/]+gcloud|Login Data|Local Storage[\\/]+leveldb|wallet\.dat|Exodus[\\/]|\.gnupg[\\/]|JSON\.stringify\(\s*process\.env\s*\)|(?:str|dict|json\.dumps)\(\s*(?:dict\(\s*)?os\.environ\b/
    )
  },
  {
    label: 'Sends data to a service attackers use to collect it',
    find: firstMatch(
      /discord(?:app)?\.com\/api\/webhooks\/|api\.telegram\.org\/bot|\/\/(?:[\w-]+\.)?(?:webhook\.site|pipedream\.net|requestbin\.\w+|interact\.sh|burpcollaborator\.net|oast\.(?:fun|live|me|pro|site|online)|canarytokens\.com|transfer\.sh|ngrok(?:-free)?\.(?:io|app))|pastebin\.com\/raw/i
    )
  },
  { label: 'Obfuscated code', find: obfuscated }
]

/** Control characters and bidirectional overrides: an excerpt must read as it is. */
const UNPRINTABLE = /[\u0000-\u0008\u000b-\u001f\u007f‪-‮⁦-⁩]/g

function finding(rule: string, file: string, text: string, index: number, lineOffset = 0): SuspiciousCode {
  let line = 1
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) line++
  const start = text.lastIndexOf('\n', index) + 1
  const end = text.indexOf('\n', index)
  const excerpt = text
    .slice(Math.max(start, index - 40), Math.min(end === -1 ? text.length : end, index + 120))
    .replace(UNPRINTABLE, '')
    .replace(/\s+/g, ' ')
    .trim()
  return { rule, file, line: line + lineOffset, excerpt }
}

function scanText(file: string, text: string, lineOffset = 0): SuspiciousCode[] {
  return RULES.flatMap((rule) => {
    const index = rule.find(text)
    return index === undefined ? [] : [finding(rule.label, file, text, index, lineOffset)]
  })
}

/**
 * A regular file really inside the checkout, small enough to be written by hand: not a link, nor reached
 * through a linked folder (a junction to the tester's files).
 */
async function readCode(checkout: string, file: string): Promise<string | undefined> {
  if (!INSIDE.test(file)) return undefined
  try {
    const path = join(checkout, file)
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > FILE_MAX) return undefined
    const rel = relative(await realpath(checkout), await realpath(path))
    return rel.startsWith('..') || rel === '' || isAbsolute(rel) ? undefined : await readFile(path, 'utf-8')
  } catch {
    return undefined
  }
}

/** Scripts a package.json body runs itself: `node scripts/setup.js && sh install.sh`. */
function filesCalled(body: string, dir: string): string[] {
  return [...body.matchAll(/(?:^|[\s;&|(])(?:node|tsx|ts-node|python3?|bash|sh)\s+([\w./-]+\.(?:[mc]?[jt]s|py|sh))(?=$|[\s;&|)])/g)].map((m) =>
    posix.normalize(dir ? `${dir}/${m[1]}` : m[1])
  )
}

/**
 * What the approved commands run, read before they run: npm's lifecycle scripts and those the commands name,
 * in every package.json of the install files, the scripts those call, and the code among the install files
 * (setup.py, binding.gyp, pnpm's hooks, patches). Findings are warnings: never a verdict either way.
 */
export async function scanInstallCode(checkout: string, commands: string[], log?: BranchLog): Promise<SuspiciousCode[]> {
  try {
    const listed = await installFiles(checkout, commands, [])
    const names = scriptsRun(commands)
    const found: SuspiciousCode[] = []
    const files = new Set([...listed, ...filesRun(commands, [])].filter((file) => CODE.test(posix.basename(file))))

    for (const pkgFile of listed.filter((file) => posix.basename(file) === 'package.json')) {
      const raw = await readCode(checkout, pkgFile)
      if (raw === undefined) continue
      let scripts: Record<string, unknown> = {}
      try {
        scripts = (JSON.parse(raw) as { scripts?: Record<string, unknown> }).scripts ?? {}
      } catch {
        continue
      }
      const dir = posix.dirname(pkgFile) === '.' ? '' : posix.dirname(pkgFile)
      for (const name of names) {
        const body = Object.hasOwn(scripts, name) ? scripts[name] : undefined
        if (typeof body !== 'string') continue
        const at = raw.indexOf(JSON.stringify(name))
        const line = at === -1 ? 0 : raw.slice(0, at).split('\n').length - 1
        found.push(...scanText(pkgFile, `"${name}": ${body}`, line))
        for (const called of filesCalled(body, dir)) files.add(called)
      }
    }

    for (const file of [...files].slice(0, FILES_MAX)) {
      if (found.length >= FINDINGS_MAX) break
      const text = await readCode(checkout, file)
      if (text !== undefined) found.push(...scanText(file, text))
    }
    const kept = found.slice(0, FINDINGS_MAX)
    log?.line(
      kept.length > 0
        ? `[scan] install code to read: ${kept.map((f) => `${f.file}:${f.line} (${f.rule})`).join(', ')}`
        : '[scan] nothing unusual in the install scripts'
    )
    return kept
  } catch (err) {
    log?.line(`[scan] install scripts not read: ${(err as Error).message.split('\n')[0]}`)
    return []
  }
}
