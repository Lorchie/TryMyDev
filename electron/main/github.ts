import { readJson, writeJson } from './fsx'
import { download, request } from './network'
import { etagsPath } from './paths'
import { githubToken } from './settings'
import { PRODUCT, type GithubSource } from './types'
import type { PullText } from '../overlay/pull'
import type { ParsedInput } from './source-url'

const API = 'https://api.github.com'
const UA = { 'User-Agent': PRODUCT.name.toLowerCase() }

interface EtagEntry {
  etag: string
  value: string
}

/**
 * Conditional requests: an unchanged branch answers 304 with no body. Only an authorized 304
 * is free — an anonymous one still counts against the 60 calls of an hour (measured
 * 2026-09-11), so anonymous checks are never automatic.
 */
function etags(): Record<string, EtagEntry> {
  return readJson<Record<string, EtagEntry>>(etagsPath(), {})
}

function rememberEtag(path: string, etag: string | null, value: string): void {
  if (!etag) return
  writeJson(etagsPath(), { ...etags(), [path]: { etag, value } })
}

/**
 * A saved token GitHub answered 401 to (expired or revoked since it was checked): left out of
 * every later request until it is replaced, so public repositories keep working anonymously.
 */
let rejected: string | undefined

/** Repositories GitHub answered 403 to the token for (an organisation's SSO or IP rules), with that token. */
const refused = new Map<string, string>()

/** `owner/repo` of an API or raw address. */
function repoOf(url: string): string | undefined {
  const match = /^https:\/\/(?:api\.github\.com\/repos|raw\.githubusercontent\.com)\/([^/]+\/[^/?]+)/.exec(url)
  return match?.[1].toLowerCase()
}

function usableToken(url?: string): string | undefined {
  const token = githubToken()
  if (!token || token === rejected) return undefined
  const repo = url ? repoOf(url) : undefined
  return repo && refused.get(repo) === token ? undefined : token
}

export function tokenRejected(): boolean {
  const token = githubToken()
  return token !== undefined && token === rejected
}

/** Anonymous by default; the token saved in Settings raises the limit and opens private repositories. */
function headers(url: string, extra: Record<string, string> = {}): Record<string, string> {
  const token = usableToken(url)
  return { ...UA, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra }
}

const limited = (res: Response): boolean =>
  (res.status === 403 || res.status === 429) &&
  (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after'))

/** Why GitHub answered 403 to the token, kept with the anonymous answer that followed. */
interface Refusal {
  message: string
  /** A fine-grained token missing a permission: what GitHub names in `X-Accepted-GitHub-Permissions`. */
  permission?: string
}

const refusals = new WeakMap<Response, Refusal>()

async function githubMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => '')
  try {
    return String((JSON.parse(text) as { message?: unknown }).message ?? '').slice(0, 300)
  } catch {
    return ''
  }
}

/** `pull_requests=read` → `Pull requests: Read-only`, as GitHub's token page words it. */
function permissionOf(res: Response): string | undefined {
  const first = res.headers.get('x-accepted-github-permissions')?.split(';')[0]?.split(',')[0]?.trim()
  const match = first ? /^([a-z_]+)=(read|write)$/.exec(first) : null
  if (!match) return undefined
  const name = match[1].replace(/_/g, ' ')
  return `${name[0].toUpperCase()}${name.slice(1)}: ${match[2] === 'read' ? 'Read-only' : 'Read and write'}`
}

/**
 * A problem with the token never stops a public repository: the request is made once more without
 * it. A 401 (expired or revoked) leaves the token out of every later request; a 403 for a missing
 * permission only out of this one; any other 403 (an organisation's SSO or IP rules) out of every
 * request for that repository.
 */
async function get(url: string, extra: Record<string, string> = {}, answerMs?: number): Promise<Response> {
  const token = usableToken(url)
  const options = answerMs ? { answerMs } : {}
  const res = await request(url, { ...options, headers: headers(url, extra) })
  if (!token || (res.status !== 401 && (res.status !== 403 || limited(res)))) return res
  let refusal: Refusal | undefined
  if (res.status === 401) rejected = token
  else {
    refusal = { message: await githubMessage(res), permission: permissionOf(res) }
    const repo = repoOf(url)
    if (!refusal.permission && repo) refused.set(repo, token)
  }
  const anonymous = await request(url, { ...options, headers: { ...UA, ...extra } })
  if (refusal) refusals.set(anonymous, refusal)
  return anonymous
}

/** What a missing permission stops TryMyDev from reading, in the tester's words. */
function reading(path: string): string {
  if (/\/pulls\//.test(path)) return 'pull requests'
  if (/\/actions\//.test(path)) return 'workflow artifacts'
  return 'the code'
}

const TOKEN_REJECTED =
  'The GitHub token saved in Settings no longer works (expired or revoked), so TryMyDev reads GitHub without it: ' +
  'public repositories only, 60 requests an hour. Replace it in Settings → GitHub access, or remove it.'

/** The error a failed response deserves — read from it, never by asking again. */
function failure(res: Response, path: string): Error {
  const repo = /^\/repos\/([^/]+\/[^/]+)/.exec(path)?.[1]
  const where = repo ? `${repo} on GitHub` : `${path} on GitHub`
  const refusal = refusals.get(res)
  if (res.status === 401) return new Error(TOKEN_REJECTED)
  if (res.status === 404) {
    if (refusal?.permission) {
      return new Error(
        `The GitHub token saved in Settings cannot read ${reading(path)} of ${repo ?? path}: ` +
          `it lacks the "${refusal.permission}" permission.\n` +
          'On GitHub, edit the token (Settings → Developer settings → Fine-grained tokens), add that permission under ' +
          'Repository permissions, and save — the token stays the same, nothing to paste again.'
      )
    }
    if (refusal) {
      return new Error(
        `GitHub refused the token saved in Settings for ${repo ?? path}` +
          (refusal.message ? `: "${refusal.message}"` : '.') +
          '\nIts organisation may require the token to be authorised for single sign-on, or restrict IP addresses. ' +
          'Without the token it is not found either, so it is private: authorise the token for that organisation on GitHub.'
      )
    }
    if (tokenRejected()) return new Error(`Cannot find ${where}.\n${TOKEN_REJECTED}\nIf this repository is private, a working token is needed.`)
    return new Error(
      `Cannot find ${where}.\n` +
        'Check the address and that the branch still exists. ' +
        (githubToken()
          ? 'If the repository is private, the token saved in Settings must be allowed to read it: on GitHub, add it ' +
            'to the token\'s Repository access, with Contents: Read-only' +
            (/\/pulls\//.test(path) ? ' and Pull requests: Read-only.' : '.')
          : 'If the repository is private, add a GitHub token in Settings.')
    )
  }
  if (limited(res)) {
    const reset = Number(res.headers.get('x-ratelimit-reset') ?? 0) * 1000
    const wait = Math.max(1, Math.ceil((reset - Date.now()) / 60000))
    const withToken = !refusals.has(res) && usableToken(`${API}${path}`) !== undefined
    return new Error(
      `GitHub's request limit is reached (${withToken ? '5,000 an hour with your token' : '60 an hour without a token'}).\n` +
        `Try again in ${wait} minute(s)` +
        (withToken ? '.' : githubToken() ? '.' : ', or add a GitHub token in Settings.')
    )
  }
  return new Error(`GitHub answered ${res.status} ${res.statusText} for ${repo ?? path}.`)
}

async function api(path: string): Promise<Response> {
  const res = await get(`${API}${path}`)
  if (!res.ok) throw failure(res, path)
  return res
}

/** Checks a token before it is kept: the hourly limit it grants, or why GitHub refused it. */
export async function rateLimit(token: string): Promise<number> {
  const res = await request(`${API}/rate_limit`, { headers: { ...UA, Authorization: `Bearer ${token}` } })
  if (res.status === 401) {
    throw new Error('GitHub does not accept this token: check it was copied whole, and that it has not expired or been revoked.')
  }
  if (!res.ok) throw failure(res, '/rate_limit')
  if (rejected === token) rejected = undefined
  const json = (await res.json()) as { resources?: { core?: { limit?: number } } }
  return json.resources?.core?.limit ?? 0
}

/** A branch or pull request, and the application it belongs to. */
export interface Resolved {
  source: GithubSource
  /** `owner/repo` at the root of the fork network: what identifies the application. */
  upstream: string
  /** A pull request's title and text, read in the same call. */
  pull?: PullText
}

interface PullJson {
  html_url?: string
  title?: string
  body?: string | null
  user?: { login?: string }
  head?: { ref?: string; repo?: { owner?: { login?: string }; name?: string } }
  base?: { repo?: { full_name?: string } }
}

function pullText(json: PullJson, owner: string, repo: string, pr: number): PullText {
  return {
    number: pr,
    url: json.html_url ?? `https://github.com/${owner}/${repo}/pull/${pr}`,
    title: json.title ?? `Pull request #${pr}`,
    ...(json.user?.login ? { author: json.user.login } : {}),
    body: json.body ?? ''
  }
}

/** A pull request's title and text again — one call, only when the tester asks. */
export async function fetchPull(repository: string, pr: number): Promise<PullText> {
  const [owner, repo] = repository.split('/')
  const json = (await (await api(`/repos/${owner}/${repo}/pulls/${pr}`)).json()) as PullJson
  return pullText(json, owner, repo, pr)
}

/** A PR URL resolves to the head repository — the fork, when the PR comes from one. */
async function resolvePull(owner: string, repo: string, pr: number): Promise<Resolved> {
  const json = (await (await api(`/repos/${owner}/${repo}/pulls/${pr}`)).json()) as PullJson
  const head = json.head
  if (!head?.ref || !head.repo?.name || !head.repo.owner?.login) {
    throw new Error(`PR #${pr} exposes no source branch (fork deleted?).`)
  }
  return {
    source: { kind: 'github', owner: head.repo.owner.login, repo: head.repo.name, ref: head.ref, pr },
    upstream: json.base?.repo?.full_name ?? `${owner}/${repo}`,
    pull: pullText(json, owner, repo, pr)
  }
}

interface RepoJson {
  full_name?: string
  default_branch?: string
  source?: { full_name?: string }
}

async function repository(owner: string, repo: string): Promise<RepoJson> {
  return (await (await api(`/repos/${owner}/${repo}`)).json()) as RepoJson
}

function rootOf(json: RepoJson, owner: string, repo: string): string {
  return json.source?.full_name ?? json.full_name ?? `${owner}/${repo}`
}

/** `owner/repo` at the root of the fork network a repository belongs to. */
export async function upstreamOf(owner: string, repo: string): Promise<string> {
  return rootOf(await repository(owner, repo), owner, repo)
}

const COMMIT_REFUSED = 'A commit is not accepted: give a branch name, or the pull request.'

/**
 * GitHub serves any commit of a fork network through every repository of it, and keeps each pull
 * request's head under the target's `refs/pull/`: a commit or a ref given as a branch would run a
 * stranger's fork under the upstream's approval. Only a branch name of that very repository is taken.
 */
function checkBranch(owner: string, repo: string, ref: string): void {
  if (
    /^[0-9a-f]{40}$/i.test(ref) ||
    /^(?:refs\/|-|\/)|\/$|\.lock$|\.\.|@\{|\/\/|[\s~^:?*[\\\x00-\x1f\x7f]/.test(ref) ||
    ref === '@'
  ) {
    throw new Error(`Not a branch of ${owner}/${repo}: "${ref}". ${COMMIT_REFUSED}`)
  }
}

/** One call: the repository gives both its default branch and the root of its forks. */
export async function resolveSource(parsed: Extract<ParsedInput, { kind: 'github' }>): Promise<Resolved> {
  if (parsed.pr) return resolvePull(parsed.owner, parsed.repo, parsed.pr)
  if (parsed.ref !== undefined) checkBranch(parsed.owner, parsed.repo, parsed.ref)

  const json = await repository(parsed.owner, parsed.repo)
  const ref = parsed.ref ?? json.default_branch
  if (!ref) throw new Error(`No default branch found for ${parsed.owner}/${parsed.repo}.`)
  return {
    source: { kind: 'github', owner: parsed.owner, repo: parsed.repo, ref },
    upstream: rootOf(json, parsed.owner, parsed.repo)
  }
}

/** Head commit of the branch, under refs/heads: never a commit nor another ref. The whole cache hinges on this one value. */
export async function headSha(src: GithubSource): Promise<string> {
  checkBranch(src.owner, src.repo, src.ref)
  const path = `/repos/${src.owner}/${src.repo}/commits/refs/heads/${encodeURIComponent(src.ref)}`
  const known = etags()[path]

  const res = await get(`${API}${path}`, {
    Accept: 'application/vnd.github.sha',
    ...(known ? { 'If-None-Match': known.etag } : {})
  })

  if (res.status === 304 && known) return known.value
  if (res.status === 422) throw new Error(`No branch "${src.ref}" in ${src.owner}/${src.repo} on GitHub. ${COMMIT_REFUSED}`)
  if (!res.ok) throw failure(res, path)
  const sha = (await res.text()).trim()
  // Anything else — a proxy's page, a cut answer — must never reach a URL or a path.
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`GitHub did not answer with a commit for ${src.owner}/${src.repo}@${src.ref}.`)
  }
  rememberEtag(path, res.headers.get('etag'), sha)
  return sha
}

export interface Artifact {
  repo: string
  id: number
  size: number
  url: string
}

/**
 * The newest artifact of that name a workflow built from this very commit — on the repository
 * itself, or on the one a pull request targets, whose workflows run its checks. GitHub serves
 * artifacts to signed-in users only: without a token there is none to find, and nothing is asked.
 */
export async function findArtifact(repos: string[], name: string, sha: string): Promise<Artifact | undefined> {
  if (!usableToken()) return undefined
  for (const repo of [...new Set(repos.map((r) => r.toLowerCase()))]) {
    const res = await get(`${API}/repos/${repo}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=50`)
    if (!res.ok) continue
    const json = (await res.json()) as {
      artifacts?: Array<{ id: number; size_in_bytes: number; expired: boolean; archive_download_url: string; workflow_run?: { head_sha?: string } }>
    }
    const found = json.artifacts?.find((a) => !a.expired && a.workflow_run?.head_sha === sha)
    if (found) return { repo, id: found.id, size: found.size_in_bytes, url: found.archive_download_url }
  }
  return undefined
}

/** An artifact is a zip; GitHub redirects to its storage, which the token does not follow to. */
export async function downloadArtifact(
  artifact: Artifact,
  dest: string,
  onProgress: (received: number, total: number) => void,
  signal?: AbortSignal
): Promise<void> {
  // The address comes from GitHub's answer: the token goes with it to GitHub's API only.
  if (new URL(artifact.url).origin !== API) throw new Error(`Refused: an artifact address outside GitHub's API: ${artifact.url}`)
  await download(artifact.url, dest, {
    headers: headers(artifact.url),
    signal,
    onProgress,
    accept: (res) => {
      if (!res.ok) throw new Error(`Could not download the artifact (HTTP ${res.status}).`)
    }
  })
}

/** At most this many submodules are asked about: one call each. */
export const SUBMODULES_MAX = 10

/**
 * The commit each submodule points to at `sha` — what an archive leaves out, and what a script
 * running `git submodule status` reads (Mailspring picks its prebuilt mailsync by it). One call per
 * path; a path GitHub does not call a submodule, or any failure, is left out: never fatal.
 */
export async function submoduleCommits(src: GithubSource, sha: string, paths: string[]): Promise<Record<string, string>> {
  const found: Record<string, string> = {}
  for (const path of paths.slice(0, SUBMODULES_MAX)) {
    const encoded = path.split('/').map(encodeURIComponent).join('/')
    try {
      const res = await get(`${API}/repos/${src.owner}/${src.repo}/contents/${encoded}?ref=${sha}`, {}, 15_000)
      if (!res.ok) {
        if (limited(res)) break
        continue
      }
      const json = (await res.json()) as { type?: unknown; sha?: unknown }
      if (json.type === 'submodule' && typeof json.sha === 'string' && /^[0-9a-f]{40}$/.test(json.sha)) found[path] = json.sha
    } catch {
      /* out of reach: the folder stays as the archive left it */
    }
  }
  return found
}

const RAW = 'https://raw.githubusercontent.com'

/**
 * A file of a repository's default branch, or undefined when it has none. Served by GitHub's raw
 * host, which does not count against the API's hourly limit.
 */
export async function rawFile(repo: string, path: string): Promise<string | undefined> {
  const res = await get(`${RAW}/${repo}/HEAD/${path.split('/').map(encodeURIComponent).join('/')}`, {}, 15_000)
  if (res.status === 404) return undefined
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${path} of ${repo}`)
  return res.text()
}

export async function downloadTarball(
  src: GithubSource,
  sha: string,
  dest: string,
  onProgress: (received: number, total: number) => void,
  signal?: AbortSignal
): Promise<void> {
  const url = `${API}/repos/${src.owner}/${src.repo}/tarball/${sha}`
  await download(url, dest, {
    headers: headers(url),
    signal,
    onProgress,
    accept: (res) => {
      if (!res.ok) throw new Error(`Could not download the sources (HTTP ${res.status}).`)
    }
  })
}
