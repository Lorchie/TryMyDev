import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, afterEach, before, describe, it } from 'node:test'
import { downloadArtifact, downloadTarball, fetchPull, headSha, rateLimit, resolveSource, submoduleCommits, tokenRejected } from './github'
import { setGithubToken } from './settings'
import { cleanup, useUserData } from './testing'

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const realFetch = globalThis.fetch
let calls: { url: string; headers: Record<string, string> }[] = []
let data: string

function mockFetch(handler: (url: string, headers: Record<string, string>) => Response): void {
  calls = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push({ url, headers })
    return handler(url, headers)
  }) as typeof fetch
}

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

before(() => {
  data = useUserData()
})
afterEach(() => {
  globalThis.fetch = realFetch
})
after(() => cleanup(data))

describe('headSha', () => {
  const src = { kind: 'github' as const, owner: 'o', repo: 'r', ref: 'feat/x' }

  it('asks for the sha of an encoded ref, anonymously, and remembers its etag', async () => {
    mockFetch(() => new Response(`${SHA}\n`, { status: 200, headers: { etag: '"v1"' } }))
    assert.equal(await headSha(src), SHA)
    assert.match(calls[0].url, /\/repos\/o\/r\/commits\/refs\/heads\/feat%2Fx$/)
    assert.equal(calls[0].headers.Accept, 'application/vnd.github.sha')
    assert.equal(calls[0].headers.Authorization, undefined)
  })

  it('checks again for free: a 304 answers from the cache', async () => {
    mockFetch((_url, headers) =>
      headers['If-None-Match'] === '"v1"' ? new Response(null, { status: 304 }) : new Response('changed')
    )
    assert.equal(await headSha(src), SHA)
    assert.equal(calls.length, 1)
  })

  it('refuses an answer that is not a commit sha', async () => {
    mockFetch(() => new Response('<html>captive portal</html>', { status: 200 }))
    await assert.rejects(headSha({ ...src, ref: 'portal' }), /did not answer with a commit for o\/r@portal/)
  })

  it('explains a missing branch, with a single request', async () => {
    mockFetch(() => new Response('{}', { status: 404, statusText: 'Not Found' }))
    await assert.rejects(headSha({ ...src, ref: 'deleted' }), /Cannot find o\/r on GitHub[\s\S]*branch still exists[\s\S]*add a GitHub token in Settings/)
    assert.equal(calls.length, 1)
  })

  it('reads a branch of that very repository, never a commit its fork network shares', async () => {
    mockFetch(() => new Response('{"message":"No commit found for SHA: refs/heads/x"}', { status: 422, statusText: 'Unprocessable Entity' }))
    await assert.rejects(headSha({ ...src, ref: SHA.slice(0, 7) }), /No branch "a1b2c3d" in o\/r on GitHub\. A commit is not accepted: give a branch name, or the pull request/)
    assert.ok(calls[0].url.endsWith('/repos/o/r/commits/refs/heads/a1b2c3d'), calls[0].url)
    for (const ref of [SHA, 'refs/pull/7/head']) {
      await assert.rejects(headSha({ ...src, ref }), /Not a branch of o\/r[\s\S]*A commit is not accepted/)
    }
    assert.equal(calls.length, 1)
  })

  it('never takes an error page for a sha, nor asks twice', async () => {
    mockFetch(() => new Response('<html>oops</html>', { status: 502, statusText: 'Bad Gateway' }))
    await assert.rejects(headSha({ ...src, ref: 'flaky' }), /GitHub answered 502 Bad Gateway/)
    assert.equal(calls.length, 1)
  })

  it('says when the anonymous rate limit is spent, for how long, and what lifts it', async () => {
    const reset = Math.floor(Date.now() / 1000) + 600
    mockFetch(
      () =>
        new Response('{}', {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }
        })
    )
    await assert.rejects(
      headSha({ ...src, ref: 'limited' }),
      /request limit is reached \(60 an hour without a token\)[\s\S]*Try again in 10 minute[\s\S]*token in Settings/
    )
  })
})

describe('with a token in Settings', () => {
  before(() => setGithubToken('github_pat_test'))
  after(() => setGithubToken(undefined))

  it('authenticates every request', async () => {
    mockFetch(() => new Response(SHA))
    await headSha({ kind: 'github' as const, owner: 'o', repo: 'private', ref: 'main' })
    assert.equal(calls[0].headers.Authorization, 'Bearer github_pat_test')

    mockFetch(() => new Response(Buffer.alloc(8)))
    await downloadTarball({ kind: 'github' as const, owner: 'o', repo: 'private', ref: 'main' }, SHA, join(data, 'p.tar.gz'), () => undefined)
    assert.equal(calls[0].headers.Authorization, 'Bearer github_pat_test')
  })

  it('sends it with an artifact address only when that address is GitHub\'s API', async () => {
    mockFetch(() => new Response(Buffer.alloc(8)))
    const artifact = { repo: 'o/r', id: 7, size: 8 }
    await assert.rejects(
      downloadArtifact({ ...artifact, url: 'https://x.example/artifacts/7/zip' }, join(data, 'a.zip'), () => undefined),
      /outside GitHub's API/
    )
    assert.equal(calls.length, 0)
    await downloadArtifact({ ...artifact, url: 'https://api.github.com/repos/o/r/actions/artifacts/7/zip' }, join(data, 'a.zip'), () => undefined)
    assert.equal(calls[0].headers.Authorization, 'Bearer github_pat_test')
  })

  it('reads a public repository anonymously once GitHub rejects the token, and says so for a private one', async () => {
    const unauthorized = (headers: Record<string, string>): Response | undefined =>
      headers.Authorization ? new Response('{}', { status: 401, statusText: 'Unauthorized' }) : undefined
    mockFetch((_url, headers) => unauthorized(headers) ?? new Response(SHA))
    assert.equal(await headSha({ kind: 'github' as const, owner: 'o', repo: 'public', ref: 'main' }), SHA)
    assert.deepEqual(calls.map((c) => c.headers.Authorization), ['Bearer github_pat_test', undefined])
    assert.equal(tokenRejected(), true)

    mockFetch((_url, headers) => unauthorized(headers) ?? new Response('{}', { status: 404, statusText: 'Not Found' }))
    await assert.rejects(headSha({ kind: 'github' as const, owner: 'o', repo: 'private', ref: 'x' }), /no longer works \(expired or revoked\)[\s\S]*public repositories only[\s\S]*a working token is needed/)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].headers.Authorization, undefined)

    mockFetch(() => json({ resources: { core: { limit: 5000 } } }))
    await rateLimit('github_pat_test')
    assert.equal(tokenRejected(), false)
  })

  it('reads a repository anonymously when an organisation refuses the token, and keeps it for the others', async () => {
    const sso = (url: string, headers: Record<string, string>): Response | undefined =>
      url.includes('/repos/org/') && headers.Authorization
        ? json({ message: 'Resource protected by organization SAML enforcement.' }, 403)
        : undefined
    mockFetch((url, headers) => sso(url, headers) ?? new Response(SHA))
    assert.equal(await headSha({ kind: 'github' as const, owner: 'org', repo: 'public', ref: 'main' }), SHA)
    assert.deepEqual(calls.map((c) => c.headers.Authorization), ['Bearer github_pat_test', undefined])
    assert.equal(tokenRejected(), false)

    mockFetch((url, headers) => sso(url, headers) ?? new Response(Buffer.alloc(8)))
    await downloadTarball({ kind: 'github' as const, owner: 'org', repo: 'public', ref: 'main' }, SHA, join(data, 'o.tar.gz'), () => undefined)
    await downloadTarball({ kind: 'github' as const, owner: 'o', repo: 'mine', ref: 'main' }, SHA, join(data, 'm.tar.gz'), () => undefined)
    assert.deepEqual(calls.map((c) => c.headers.Authorization), [undefined, 'Bearer github_pat_test'])

    mockFetch((url, headers) => sso(url, headers) ?? new Response('{}', { status: 404, statusText: 'Not Found' }))
    await assert.rejects(
      headSha({ kind: 'github' as const, owner: 'org', repo: 'secret', ref: 'main' }),
      /refused the token saved in Settings for org\/secret: "Resource protected by organization SAML enforcement\."[\s\S]*single sign-on/
    )
    assert.equal(calls.length, 2)
  })

  it('names the permission a token lacks, and keeps using it for the rest of that repository', async () => {
    const noPulls = (url: string, headers: Record<string, string>): Response | undefined =>
      url.includes('/pulls/') && headers.Authorization
        ? new Response(JSON.stringify({ message: 'Resource not accessible by personal access token' }), {
            status: 403,
            headers: { 'x-accepted-github-permissions': 'pull_requests=read' }
          })
        : undefined
    mockFetch((url, headers) => noPulls(url, headers) ?? new Response('{}', { status: 404, statusText: 'Not Found' }))
    await assert.rejects(
      fetchPull('team/secret', 4),
      /cannot read pull requests of team\/secret: it lacks the "Pull requests: Read-only" permission/
    )
    assert.deepEqual(calls.map((c) => c.headers.Authorization), ['Bearer github_pat_test', undefined])

    mockFetch(() => new Response(SHA))
    await headSha({ kind: 'github' as const, owner: 'team', repo: 'secret', ref: 'main' })
    assert.equal(calls[0].headers.Authorization, 'Bearer github_pat_test')
  })

  it('says a private repository must be readable by the token', async () => {
    mockFetch(() => new Response('{}', { status: 404, statusText: 'Not Found' }))
    await assert.rejects(
      headSha({ kind: 'github' as const, owner: 'o', repo: 'gone', ref: 'main' }),
      /Cannot find o\/gone on GitHub[\s\S]*token saved in Settings must be allowed to read it/
    )
    assert.equal(calls.length, 1)
  })
})

describe('rateLimit', () => {
  it('reads the hourly limit a token grants', async () => {
    mockFetch(() => json({ resources: { core: { limit: 5000 } } }))
    assert.equal(await rateLimit('github_pat_x'), 5000)
    assert.equal(calls[0].headers.Authorization, 'Bearer github_pat_x')
  })

  it('refuses a token GitHub rejects', async () => {
    mockFetch(() => new Response('{}', { status: 401 }))
    await assert.rejects(rateLimit('bad'), /does not accept this token/)
  })
})

describe('resolveSource', () => {
  it('resolves a fork to the root of its network and to its default branch', async () => {
    mockFetch(() =>
      json({ full_name: 'someone/modly', default_branch: 'main', source: { full_name: 'lightningpixel/modly' } })
    )
    assert.deepEqual(await resolveSource({ kind: 'github' as const, owner: 'someone', repo: 'modly' }), {
      source: { kind: 'github' as const, owner: 'someone', repo: 'modly', ref: 'main' },
      upstream: 'lightningpixel/modly'
    })
  })

  it('keeps the ref it was given, and follows a repository that moved', async () => {
    mockFetch(() => json({ full_name: 'Comfy-Org/ComfyUI', default_branch: 'master' }))
    assert.deepEqual(await resolveSource({ kind: 'github' as const, owner: 'comfyanonymous', repo: 'ComfyUI', ref: 'dev' }), {
      source: { kind: 'github' as const, owner: 'comfyanonymous', repo: 'ComfyUI', ref: 'dev' },
      upstream: 'Comfy-Org/ComfyUI'
    })
  })

  it('refuses a commit or a ref outside the branches, before asking GitHub', async () => {
    mockFetch(() => json({ full_name: 'o/r', default_branch: 'main' }))
    for (const ref of [SHA, SHA.toUpperCase(), 'refs/pull/7/head', 'refs/heads/main', 'main~1', 'main^', 'a..b', '-x']) {
      await assert.rejects(resolveSource({ kind: 'github' as const, owner: 'o', repo: 'r', ref }), /give a branch name, or the pull request/, ref)
    }
    assert.equal(calls.length, 0)
  })

  it('resolves a pull request to the branch of its fork, under the repository it targets, with its text', async () => {
    mockFetch(() =>
      json({
        html_url: 'https://github.com/lightningpixel/modly/pull/7',
        title: 'Fix export',
        body: '- [ ] Export a mesh',
        user: { login: 'someone' },
        head: { ref: 'fix', repo: { name: 'modly', owner: { login: 'someone' } } },
        base: { repo: { full_name: 'lightningpixel/modly' } }
      })
    )
    assert.deepEqual(await resolveSource({ kind: 'github' as const, owner: 'lightningpixel', repo: 'modly', pr: 7 }), {
      source: { kind: 'github' as const, owner: 'someone', repo: 'modly', ref: 'fix', pr: 7 },
      upstream: 'lightningpixel/modly',
      pull: {
        number: 7,
        url: 'https://github.com/lightningpixel/modly/pull/7',
        title: 'Fix export',
        author: 'someone',
        body: '- [ ] Export a mesh'
      }
    })
    assert.equal(calls.length, 1, 'the text comes with the call that resolves the branch')
    assert.match(calls[0].url, /\/repos\/lightningpixel\/modly\/pulls\/7$/)
  })

  it('reads a pull request with no description as an empty one', async () => {
    const pull = await (async () => {
      mockFetch(() => json({ body: null, head: { ref: 'fix', repo: { name: 'r', owner: { login: 'o' } } } }))
      return (await resolveSource({ kind: 'github' as const, owner: 'o', repo: 'r', pr: 3 })).pull
    })()
    assert.deepEqual(pull, { number: 3, url: 'https://github.com/o/r/pull/3', title: 'Pull request #3', body: '' })
  })

  it('reads a pull request again on request', async () => {
    mockFetch(() => json({ title: 'New title', body: 'text', html_url: 'https://github.com/o/r/pull/5' }))
    assert.deepEqual(await fetchPull('o/r', 5), { number: 5, url: 'https://github.com/o/r/pull/5', title: 'New title', body: 'text' })
    assert.match(calls[0].url, /\/repos\/o\/r\/pulls\/5$/)
  })

  it('explains a pull request whose fork is gone', async () => {
    mockFetch(() => json({ head: { ref: 'fix', repo: null } }))
    await assert.rejects(resolveSource({ kind: 'github' as const, owner: 'o', repo: 'r', pr: 9 }), /fork deleted/)
  })

  it('refuses a repository without a default branch', async () => {
    mockFetch(() => json({ full_name: 'o/empty' }))
    await assert.rejects(resolveSource({ kind: 'github' as const, owner: 'o', repo: 'empty' }), /No default branch found for o\/empty/)
  })
})

describe('downloadTarball', () => {
  it('streams the archive to disk and reports progress', async () => {
    const body = Buffer.alloc(64 * 1024, 7)
    mockFetch(() => new Response(body, { status: 200, headers: { 'content-length': String(body.length) } }))
    const target = join(data, 'sources.tar.gz')
    const seen: number[] = []

    await downloadTarball({ kind: 'github' as const, owner: 'o', repo: 'r', ref: 'main' }, SHA, target, (received, total) => {
      assert.equal(total, body.length)
      seen.push(received)
    })

    assert.equal(readFileSync(target).length, body.length)
    assert.equal(seen.at(-1), body.length)
    assert.match(calls[0].url, new RegExp(`/repos/o/r/tarball/${SHA}$`))
  })

  it('fails on an error status', async () => {
    mockFetch(() => new Response('', { status: 404 }))
    await assert.rejects(
      downloadTarball({ kind: 'github' as const, owner: 'o', repo: 'r', ref: 'main' }, SHA, join(data, 'x.tar.gz'), () => undefined),
      /Could not download the sources \(HTTP 404\)/
    )
  })
})

describe('submoduleCommits', () => {
  const src = { kind: 'github' as const, owner: 'o', repo: 'r', ref: 'main' }
  const SUB = 'f'.repeat(40)

  it("reads each submodule's commit at that sha, and leaves out what is not one", async () => {
    mockFetch((url) => {
      if (url.includes('/contents/mailsync?')) return json({ type: 'submodule', sha: SUB })
      if (url.includes('/contents/libs/a%20b?')) return json({ type: 'dir', sha: SUB })
      if (url.includes('/contents/bad?')) return json({ type: 'submodule', sha: 'not a sha' })
      return json({ message: 'Not Found' }, 404)
    })
    assert.deepEqual(await submoduleCommits(src, SHA, ['mailsync', 'libs/a b', 'bad', 'gone']), { mailsync: SUB })
    assert.equal(calls[0].url, `https://api.github.com/repos/o/r/contents/mailsync?ref=${SHA}`)
    assert.equal(calls.length, 4)
  })

  it('stops asking once the hourly limit is reached, and never throws', async () => {
    mockFetch(() => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }))
    assert.deepEqual(await submoduleCommits(src, SHA, ['a', 'b', 'c']), {})
    assert.equal(calls.length, 1)
    mockFetch(() => {
      throw new Error('offline')
    })
    assert.deepEqual(await submoduleCommits(src, SHA, ['a']), {})
  })
})
