import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { redactText, redactUrl } from './redact'

const home = process.platform === 'win32' ? 'C:\\Users\\Jérôme' : '/home/jerome'

describe('redactText', () => {
  it('masks tokens whose shape is known', () => {
    // Fake tokens, put together at run time: written whole, secret scanners take them for real ones.
    const samples = [
      ['ghp', '_abcdefghijklmnopqrstuvwxyz0123456789'],
      ['github', '_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz'],
      ['glpat', '-abcdefghijklmnopqrstu'],
      ['sk-ant', '-api03-abcdefghijklmnopqrstuvwxyz'],
      ['sk-proj', '-abcdefghijklmnopqrstuvwxyz012345'],
      ['hf', '_abcdefghijklmnopqrstuvwxyzABCD'],
      ['xoxb', '-1234567890-abcdefghij'],
      ['AKIA', 'IOSFODNN7EXAMPLE'],
      ['AIza', 'SyA-abcdefghijklmnopqrstuvwxyz01234'],
      ['npm', '_abcdefghijklmnopqrstuvwxyz0123456789'],
      ['eyJhbGciOiJIUzI1NiJ9', '.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U']
    ].map((parts) => parts.join(''))
    for (const token of samples) {
      const out = redactText(`loaded ${token} ok`)
      assert.equal(out, 'loaded [redacted] ok', token)
    }
  })

  it('masks a private key across its lines', () => {
    const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA\nAAAABG5vbmU=\n-----END OPENSSH PRIVATE KEY-----'
    assert.equal(redactText(`key:\n${key}\ndone`), 'key:\n[redacted]\ndone')
  })

  it('keeps the name of a secret and drops its value', () => {
    assert.equal(redactText('GITHUB_TOKEN=abc123 NODE_ENV=dev'), 'GITHUB_TOKEN=[redacted] NODE_ENV=dev')
    assert.equal(redactText('{"password": "hunter2", "user": 1}'), '{"password": [redacted], "user": 1}')
    assert.equal(redactText("api_key: 'xyz'"), 'api_key: [redacted]')
    assert.equal(redactText('Authorization: Bearer abcdefghijklmnop'), 'Authorization: [redacted] [redacted]')
    assert.equal(redactText('sent with Bearer abcdefghijklmnop'), 'sent with Bearer [redacted]')
  })

  it('masks e-mail addresses, credentials and parameters of web addresses', () => {
    assert.equal(redactText('signed in as jane.doe+test@example.co.uk'), 'signed in as [email]')
    assert.equal(redactText('GET https://user:pass@api.example.com/v1'), 'GET https://[user]@api.example.com/v1')
    assert.equal(
      redactText('fetch https://api.example.com/items?q=holiday&key=1 failed'),
      'fetch https://api.example.com/items?… failed'
    )
    assert.equal(redactText('GET https://x.dev/a?b=1: refused.'), 'GET https://x.dev/a?…: refused.')
  })

  it('changes nothing when masking again what it masked', () => {
    const once = redactText('GET https://x.dev/a?b=1: token=abc for me@x.dev in C:\\Users\\Bob\\x')
    assert.equal(redactText(once), once)
  })

  it('replaces the home folder, in either slash, and anybody else’s user folder', () => {
    const withHome = { home }
    if (process.platform === 'win32') {
      assert.equal(redactText('at C:\\Users\\Jérôme\\app\\main.js', withHome), 'at ~\\app\\main.js')
      assert.equal(redactText('at c:/users/jérôme/app/main.js', withHome), 'at ~/app/main.js')
      assert.equal(redactText('"C:\\\\Users\\\\Jérôme\\\\x"', withHome), '"~\\\\x"')
    } else {
      assert.equal(redactText('at /home/jerome/app/main.js', withHome), 'at ~/app/main.js')
    }
    assert.equal(redactText('C:\\Users\\Someone\\file.txt and /Users/other/x', withHome), 'C:\\Users\\[user]\\file.txt and /Users/[user]/x')
  })

  it('masks the home folder only up to its end: a longer name is somebody else', () => {
    const jean = { home: 'C:\\Users\\Jean' }
    assert.equal(redactText('C:\\Users\\Jeanne\\x', jean), 'C:\\Users\\[user]\\x')
    assert.equal(redactText('C:\\Users\\Jean Dupont\\x', jean), 'C:\\Users\\[user]\\x')
    assert.equal(redactText('C:\\Users\\Jean\\x and C:\\Users\\Jean', jean), '~\\x and ~')
    assert.equal(redactText('in "C:\\Users\\Jean": denied', jean), 'in "~": denied')
    assert.equal(redactText('at /home/ann/x, /home/anna/y', { home: '/home/ann' }), 'at ~/x, /home/[user]/y')
  })

  it('masks the home folder written in JSON, with escaped characters', () => {
    const jerome = { home: 'C:\\Users\\Jérôme' }
    assert.equal(redactText('"C:\\\\Users\\\\J\\u00e9r\\u00f4me\\\\x"', jerome), '"~\\\\x"')
    assert.equal(redactText('"C:\\\\Users\\\\J\\u00E9r\\u00F4me"', jerome), '"~"')
    assert.equal(redactText('"C:\\\\Users\\\\Jérôme\\\\x"', jerome), '"~\\\\x"')
  })

  it('masks the home folder and anybody’s, encoded in an address or escaped as \\u005c', () => {
    const jean = { home: 'C:\\Users\\Jean' }
    assert.equal(redactText('GET /open?path=C%3A%5CUsers%5CJean%5Cx', jean), 'GET /open?path=~%5Cx')
    assert.equal(redactText('"C:\\u005cUsers\\u005cJean\\u005cx"', jean), '"~\\u005cx"')
    assert.equal(redactText('?f=C%3A%5CUsers%5CBob%5Cx'), '?f=C%3A%5CUsers%5C[user]%5Cx')
    assert.equal(redactText('"C:\\u005cUsers\\u005cBob\\u005cx"'), '"C:\\u005cUsers\\u005c[user]\\u005cx"')
    assert.equal(redactText('/files/%2Fhome%2Fbob%2Fx'), '/files/%2Fhome%2F[user]%2Fx')
    // Its end is still where the name ends.
    assert.equal(redactText('C%3A%5CUsers%5CJeanne%5Cx', jean), 'C%3A%5CUsers%5C[user]%5Cx')
  })

  it('masks anybody’s user folder, named with spaces or escaped in JSON', () => {
    assert.equal(redactText('C:\\Users\\Bob Smith\\x'), 'C:\\Users\\[user]\\x')
    assert.equal(redactText('"C:\\\\Users\\\\Bob\\\\app"'), '"C:\\\\Users\\\\[user]\\\\app"')
    assert.equal(redactText('"C:\\\\Users\\\\J\\u00e9r\\u00f4me\\\\x"'), '"C:\\\\Users\\\\[user]\\\\x"')
    assert.equal(redactText('/Users/Mary Ann Lee/Library/x'), '/Users/[user]/Library/x')
    // A sentence after a folder is no folder name.
    assert.equal(redactText('C:\\Users\\Bob went home, see C:\\x'), 'C:\\Users\\[user] went home, see C:\\x')
    assert.equal(redactText('cd /home/bob and run ./x'), 'cd /home/[user] and run ./x')
  })

  it('masks more secrets whose shape or name is known', () => {
    const samples = [
      ['sk', '_live_', 'abcdefghijklmnop0123'],
      ['rk', '_live_', 'abcdefghijklmnop0123'],
      ['sk', '_test_', 'abcdefghijklmnop0123'],
      ['xapp', '-1-A0123456789-0123456789-abcdef'],
      ['ya29', '.a0AfH6SMBabcdefghijklmnopqrstuvwxyz']
    ].map((parts) => parts.join(''))
    for (const token of samples) assert.equal(redactText(`loaded ${token} ok`), 'loaded [redacted] ok', token)
    const pgp = ['-----BEGIN PGP PRIVATE KEY BLOCK-----', 'lQOYBF0abc', '=Ab12', '-----END PGP PRIVATE KEY BLOCK-----'].join('\n')
    assert.equal(redactText(`key:\n${pgp}\ndone`), 'key:\n[redacted]\ndone')
    assert.equal(redactText('curl -u admin:s3cr3tpass https://x.dev'), 'curl -u [redacted] https://x.dev')
    assert.equal(redactText('curl --user admin:s3cr3tpass x'), 'curl --user [redacted] x')
    assert.equal(redactText('login --password hunter2 --token abc123 --verbose'), 'login --password [redacted] --token [redacted] --verbose')
    assert.equal(redactText('Cookie: a=1; user_session=abcdef; theme=dark'), 'Cookie: [redacted]')
    assert.equal(redactText('{"auths":{"ghcr.io":{"auth":"dXNlcjpwYXNz"}}}'), '{"auths":{"ghcr.io":{"auth":[redacted]}}}')
    assert.equal(redactText('from 2a01:e0a:1f2:3b40::1c and [2001:db8:85a3::8a2e:370:7334]:443'), 'from [ip] and [[ip]]:443')
  })

  it('leaves loopback, link-local and private IPv6 addresses, times and hashes alone', () => {
    const line = 'listening on [::1]:3000, fe80::1c2b:3d4e%12, fd12:3456::1, ::ffff:127.0.0.1 at 12:30:45 mac 00:1a:2b:3c:4d:5e std::vector'
    assert.equal(redactText(line), line)
  })

  it('leaves ordinary command lines and logs alone', () => {
    for (const line of [
      'git push -u origin main',
      'pip install -U torch --index-url https://download.pytorch.org/whl/cu128',
      'npm run build -- --mode production',
      'auth: failed for this request, retrying',
      'oauth_provider=github author: Jane',
      'Cookies are disabled in this window',
      'token expired, refreshing',
      'model stable-diffusion-v1-5 loaded from C:\\models\\sd',
      'GET /api/generate/status 200 in 12:01:02'
    ]) {
      assert.equal(redactText(line), line)
    }
  })

  it('masks the computer name', () => {
    assert.equal(redactText('connected to DESKTOP-4F2K9 on port 80', { hostname: 'DESKTOP-4F2K9' }), 'connected to [host] on port 80')
  })

  it('masks public IPv4 addresses only', () => {
    assert.equal(
      redactText('from 82.64.12.7 to 127.0.0.1, 192.168.1.20, 10.0.0.2 and 172.20.1.1'),
      'from [ip] to 127.0.0.1, 192.168.1.20, 10.0.0.2 and 172.20.1.1'
    )
    assert.equal(redactText('Chrome/132.0.6834.83 and Windows 10.0.26200'), 'Chrome/132.0.6834.83 and Windows 10.0.26200')
  })

  it('leaves ordinary log lines alone', () => {
    const line = '[FastAPI] INFO: Uvicorn running on http://127.0.0.1:8765 (Press CTRL+C to quit) — model hunyuan3d-mini/generate'
    assert.equal(redactText(line), line)
  })
})

describe('redactUrl', () => {
  it('drops credentials, parameters and data fragments, and keeps routes', () => {
    assert.equal(redactUrl('https://me:secret@example.com/app/page?session=1#/models'), 'https://example.com/app/page?…#/models')
    assert.equal(redactUrl('http://localhost:5173/callback#access_token=abc&state=1'), 'http://localhost:5173/callback#…')
    assert.equal(redactUrl('http://127.0.0.1:8188/'), 'http://127.0.0.1:8188/')
  })

  it('masks tokens in the path or the route of an address', () => {
    assert.equal(redactUrl('https://app.example/#/invite/8f3a9c2e7b1d4f6a8f3a'), 'https://app.example/#/invite/[redacted]')
    assert.equal(redactUrl('https://app.example/reset/Xk9vQ2pLmN8rT4wZa1'), 'https://app.example/reset/[redacted]')
    assert.equal(redactUrl('https://x.dev/i/550e8400-e29b-41d4-a716-446655440000/edit'), 'https://x.dev/i/[redacted]/edit')
    for (const url of [
      'https://huggingface.co/stabilityai/stable-diffusion-v1-5/resolve/main/model.safetensors',
      'http://127.0.0.1:8188/assets/index-8f3a9c2e.js',
      'https://github.com/Lorchie/TryMyDev/pull/364#/hunyuan3d-mini/generate',
      'https://app.example/projects/12345/settings'
    ]) {
      assert.equal(redactUrl(url), url)
    }
  })

  it('masks the home folder of a file address', () => {
    const file = process.platform === 'win32' ? 'file:///C:/Users/J%C3%A9r%C3%B4me/app/out/index.html#/generate' : 'file:///home/jerome/app/out/index.html#/generate'
    assert.equal(redactUrl(file, { home }), 'file:///~/app/out/index.html#/generate')
  })

  it('masks a home starting with a slash without swallowing the slashes before it', () => {
    const posix = { home: '/home/jerome' }
    assert.equal(redactText('at /home/jerome/app/main.js', posix), 'at ~/app/main.js')
    assert.equal(redactUrl('file:///home/jerome/app/index.html#/models', posix), 'file:///~/app/index.html#/models')
  })

  it('falls back to masking text that is no URL', () => {
    assert.equal(redactUrl('not a url token=abc'), 'not a url token=[redacted]')
  })
})

describe('masking hostile text', () => {
  it('reads 256 KB of what a pattern almost matches quickly: a log line is never a reason to freeze', () => {
    const context = { home: 'C:\Users\Jean', hostname: 'PC' }
    const units = ['%5C', '\u005c', 'C%3A%5CUsers%5CJea', 'a.b-', 'https://a/', '1.2.3.', 'eyJhbGciOi.', 'a@b.', '-u a:', 'x://u:']
    for (const unit of units) {
      const text = unit.repeat(Math.ceil(262_144 / unit.length))
      const started = performance.now()
      redactText(text, context)
      const ms = performance.now() - started
      assert.ok(ms < 2_000, `${unit}: ${Math.round(ms)} ms`)
    }
  })
})
