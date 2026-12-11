/**
 * `trymydev://open?url=<GitHub address>`: a link on a pull request ("Try this pull request in TryMyDev", docs/try)
 * opens TryMyDev with that address in the Add box. It only fills the box: nothing is added, fetched or started
 * until the tester clicks, and the approval still shows every command. Only a GitHub repository, branch or pull
 * request is taken — never a local folder, a network path or another host.
 */
export const PROTOCOL = 'trymydev'

/** The same addresses docs/try/try.js accepts: keep both in step. */
const GITHUB = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})(?:\/tree\/([A-Za-z0-9._/-]{1,200})|\/pull\/([1-9]\d{0,6}))?$/

/** The GitHub address a `trymydev://` link carries, when it is one; undefined for anything else. */
export function linkTarget(link: string): string | undefined {
  if (typeof link !== 'string' || link.length > 1_000 || !link.toLowerCase().startsWith(`${PROTOCOL}://`)) return undefined
  let parsed: URL
  try {
    parsed = new URL(link)
  } catch {
    return undefined
  }
  if (parsed.hostname !== 'open') return undefined
  const target = parsed.searchParams.get('url')?.trim().replace(/\/+$/, '')
  const match = target?.match(GITHUB)
  if (!target || !match) return undefined
  const [, , repo, branch] = match
  if (repo === '.' || repo === '..') return undefined
  if (branch && (branch.includes('..') || branch.includes('//') || branch.startsWith('/'))) return undefined
  return target
}

/** The link among a process's arguments: Windows and Linux start TryMyDev (or a second instance) with it. */
export function linkIn(argv: string[]): string | undefined {
  for (const arg of argv) {
    const target = linkTarget(arg)
    if (target) return target
  }
  return undefined
}

/** The last address a link brought, until the window takes it. */
let pending: string | undefined

export function keepLink(target: string | undefined): boolean {
  if (!target) return false
  pending = target
  return true
}

export function takeLink(): string | undefined {
  const target = pending
  pending = undefined
  return target
}
