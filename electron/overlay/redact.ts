/**
 * Masks what a bug report must not carry. Applied when something is recorded, not when
 * the report is written, so nothing sensitive sits in memory longer than it has to.
 * Patterns only catch what they know: the tester still reads the report before sending it.
 */

import { isIP } from 'net'
import { homedir, hostname } from 'os'

export interface RedactContext {
  /** The tester's home folder, replaced by `~`. */
  home?: string
  /** The computer's name, which logs and prompts often print. */
  hostname?: string
}

/** This computer's: what every report made here masks. */
export const machineContext = (): RedactContext => ({ home: homedir(), hostname: hostname() })

const MASK = '[redacted]'

/** Credentials whose shape is known, whatever surrounds them. */
const TOKENS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g,
  /\bhf_[A-Za-z0-9]{20,}\b/g,
  /\b(?:xox[abeprs]|xapp)-[A-Za-z0-9-]{10,}\b/g,
  /\bya29\.[A-Za-z0-9_-]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
]

/** `Authorization: Bearer …`, `token=…`, `"password": "…"`, `GITHUB_TOKEN=…`: the name stays, the value goes. */
const NAMED_SECRET =
  /\b([A-Za-z0-9_.-]{0,40}(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|session[_-]?id|cookie|authorization)[A-Za-z0-9_.-]{0,40})(["']?\s*[:=]\s*)(\[redacted\]|"[^"]*"|'[^']*'|[^\s,;&"'}\]]+)/gi
const AUTH_SCHEME = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g
/** A cookie header carries every session at once: its whole value goes. */
const COOKIE_HEADER = /\b((?:set-)?cookie)(["']?\s*:\s*)(?!\[redacted\])[^\r\n"']+/gi
/** Docker's and npm's `"auth": "<base64 of user:password>"`; a bare `auth:` in a log line is a word. */
const JSON_AUTH = /("auth"\s*:\s*)"[^"]*"/gi
/** `curl -u user:password`, `--password hunter2`: `git push -u origin` has no colon. */
const USER_OPTION = /(\s(?:-u|--user)(?:\s+|=))[^\s:]+:\S+/g
const SECRET_OPTION = /(\s--(?:password|passwd|pass|token|secret|api-key|apikey|auth-token|access-token|client-secret)\s+)(?!-)\S+/gi
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@:]{1,256}(?::[^\s/@]{0,256})?@/gi
/** Parameters of web addresses: tokens, e-mails and search terms travel there. */
const URL_QUERY = /\b((?:https?|wss?|ftp):\/\/[^\s?#"'<>]{1,2048})\?([^\s#"'<>]*)/gi
/** Punctuation that ends a sentence, not a query: `…?a=1: failed` keeps its colon. */
const TRAILING = /[.,:;!)\]]+$/
/** Bounded as the standard bounds it: unbounded, a long base64 line took a minute to read for want of an `@`. */
const EMAIL = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g
/** A character of a folder's name, or one escaped by JSON (`\u00e9`, `\\u00e9` written twice over). */
const NAME_CHAR = '(?:(?!%5[cC]|%2[fF])[^\\\\/\\s"\'`:*?<>|]|\\\\{1,2}u(?!00(?:5[cC]|2[fF]))[0-9A-Fa-f]{4})'
/** A separator as written, doubled or escaped by JSON (`\`), or encoded in an address (`%5C`, `%2F`). */
const SEP = '(?:\\\\{1,2}u00(?:5[cC]|2[fF])|%5[cC]|%2[fF]|[\\\\/])'
/**
 * A name with spaces only counts as one when a separator follows it (`Bob Smith\x`), and never
 * across `.` or `..`: `C:\Users\Bob went home` and `/home/bob and run ./x` stop at the name.
 */
const MORE_WORDS = `(?: (?!\\.{1,2}[\\\\/])${NAME_CHAR}+){1,4}(?=${SEP})`
/** Somebody's folder, when it is not the tester's own, in any of SEP's spellings. */
const USER_FOLDER = new RegExp(`(${SEP}{1,2})(Users|home)(${SEP}{1,2})(?!\\[user\\])${NAME_CHAR}+(?:${MORE_WORDS})?`, 'gi')
/** Public IPv4 addresses; loopback and private ranges say nothing about anyone. */
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g
/** What may be an IPv6 address; `isIP` decides. */
const IPV6 = /(?<![\w:.])[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?![\w:]|\.\d)/g

/** Only global unicast (2000::/3): loopback, link-local, unique local and mapped addresses say nothing about anyone. */
const isPublicIpv6 = (ip: string): boolean => isIP(ip) === 6 && /^[23][0-9a-f]{3}:/i.test(ip)

/** Only a real public address: `132.0.6834.83` is a Chrome version, and private ranges say nothing about anyone. */
function isPublicIp(ip: string): boolean {
  const [a, b, ...rest] = ip.split('.').map(Number)
  if ([a, b, ...rest].some((part) => part > 255)) return false
  return !(a === 127 || a === 10 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254))
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A character as written, or as JSON escapes it when it is not ASCII (`é` → `\u00e9`, `\\u00e9`). */
const spelled = (char: string): string => {
  const code = char.charCodeAt(0)
  if (char === ':') return '(?::|%3[aA])'
  if (code < 0x80) return escapeRegExp(char)
  const hex = code.toString(16).padStart(4, '0').replace(/[a-f]/g, (d) => `[${d}${d.toUpperCase()}]`)
  return `(?:${char}|\\\\{1,2}u${hex})`
}

/**
 * The home folder in every spelling a log may use: either slash, doubled by JSON, its letters
 * escaped, and any case on Windows. It ends where its name does: `C:\Users\Jean` is not
 * `C:\Users\Jeanne` nor `C:\Users\Jean Dupont\x`, which are somebody else's.
 */
function homePattern(home: string): RegExp | undefined {
  const trimmed = home.replace(/[\\/]+$/, '')
  if (trimmed.length < 3) return undefined
  const parts = trimmed
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((part) => Array.from({ length: part.length }, (_, i) => spelled(part[i])).join(''))
  // A home starting with a slash takes that one slash: `file:///home/me` keeps the others.
  const lead = /^[\\/]/.test(trimmed) ? SEP : ''
  const end = `(?!${NAME_CHAR}|${MORE_WORDS})`
  return new RegExp(lead + parts.join(`${SEP}{1,2}`) + end, process.platform === 'win32' ? 'gi' : 'g')
}

export function redactText(text: string, context: RedactContext = {}): string {
  let out = text
  for (const token of TOKENS) out = out.replace(token, MASK)
  out = out
    .replace(AUTH_SCHEME, `$1 ${MASK}`)
    .replace(COOKIE_HEADER, `$1$2${MASK}`)
    .replace(JSON_AUTH, `$1${MASK}`)
    .replace(USER_OPTION, `$1${MASK}`)
    .replace(SECRET_OPTION, `$1${MASK}`)
    .replace(URL_CREDENTIALS, '$1[user]@')
    .replace(URL_QUERY, (_match, base: string, query: string) => `${base}?…${query.match(TRAILING)?.[0] ?? ''}`)
    .replace(NAMED_SECRET, `$1$2${MASK}`)
    .replace(EMAIL, '[email]')
  const home = context.home ? homePattern(context.home) : undefined
  if (home) out = out.replace(home, '~')
  out = out.replace(USER_FOLDER, '$1$2$3[user]')
  if (context.hostname && context.hostname.length >= 3) {
    out = out.replace(new RegExp(`\\b${escapeRegExp(context.hostname)}\\b`, 'gi'), '[host]')
  }
  return out.replace(IPV4, (ip) => (isPublicIp(ip) ? '[ip]' : ip)).replace(IPV6, (ip) => (isPublicIpv6(ip) ? '[ip]' : ip))
}

/**
 * A path or route segment that reads as a secret, not a word or a short id: hex of 20 or more
 * (a UUID too), or a part of 16 or more mixing letters and digits. `stable-diffusion-v1-5` and
 * `index-8f3a9c2e.js` stay.
 */
function secretSegment(segment: string): boolean {
  if (/^[0-9a-f-]+$/i.test(segment) && segment.replace(/-/g, '').length >= 20) return true
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return false
  return segment.split(/[-_]/).some((part) => part.length >= 16 && /\d/.test(part) && /[A-Za-z]/.test(part))
}

const maskSegments = (path: string): string =>
  path
    .split('/')
    .map((segment) => (secretSegment(segment) ? MASK : segment))
    .join('/')

/**
 * An address the application went to: no credentials, no parameters, and a fragment only
 * when it looks like a route (`#/models`) rather than data (`#access_token=…`).
 */
export function redactUrl(url: string, context: RedactContext = {}): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return redactText(url, context)
  }
  const hash = parsed.hash && !/[=&]/.test(parsed.hash) && parsed.hash.length <= 80 ? maskSegments(parsed.hash) : parsed.hash ? '#…' : ''
  const query = parsed.search ? '?…' : ''
  if (parsed.protocol === 'file:') {
    // The path is masked on its own, then the address rebuilt: `/home/me/app` becomes `~/app`,
    // and `file:///~/app` on every system.
    const path = redactText(decoded(parsed.pathname), context)
    return redactText(`file://${path.startsWith('/') ? '' : '/'}${path}${query}${hash}`, context)
  }
  return redactText(`${parsed.protocol}//${parsed.host}${maskSegments(decoded(parsed.pathname))}${query}${hash}`, context)
}
