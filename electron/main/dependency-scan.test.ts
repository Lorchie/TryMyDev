import assert from 'node:assert/strict'
import { chmodSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { after, describe, it } from 'node:test'
import { readScan, scanArgs, scanDependencies } from './dependency-scan'
import { BranchLog } from './logger'
import { osvAsset } from './runtimes/osv'
import { cleanup, tempDir, useUserData } from './testing'

const data = useUserData()
const dirs: string[] = [data]
after(() => cleanup(...dirs))

const output = (checkout: string): string =>
  JSON.stringify({
    results: [
      {
        source: { path: join(checkout, 'web', 'package-lock.json'), type: 'lockfile' },
        packages: [
          {
            package: { name: 'event-stream-x', version: '3.3.6', ecosystem: 'npm' },
            vulnerabilities: [{ id: 'MAL-2025-1234', summary: 'Malicious code in event-stream-x (npm)' }, { id: 'GHSA-aaaa' }]
          },
          { package: { name: 'lodash', version: '4.17.15', ecosystem: 'npm' }, vulnerabilities: [{ id: 'GHSA-bbbb' }, { id: 'GHSA-cccc' }] },
          // GitHub's own malware advisory, with no OpenSSF twin: CWE-506.
          {
            package: { name: 'crossenv', version: '6.1.1', ecosystem: 'npm' },
            vulnerabilities: [{ id: 'GHSA-c2m4-w5hm-vqjw', summary: 'crossenv is malware', database_specific: { cwe_ids: ['CWE-506'] } }]
          }
        ]
      },
      {
        source: { path: '/somewhere/else/requirements.txt', type: 'lockfile' },
        packages: [{ package: { name: 'requests', version: '2.0.0', ecosystem: 'PyPI' }, vulnerabilities: [{ id: 'PYSEC-1' }] }]
      }
    ]
  })

describe('readScan', () => {
  it('names malicious packages one by one and counts the vulnerable ones once', () => {
    const checkout = tempDir()
    dirs.push(checkout)
    const scan = readScan(output(checkout), checkout)
    assert.deepEqual(scan.malicious, [
      {
        id: 'MAL-2025-1234',
        ecosystem: 'npm',
        name: 'event-stream-x',
        version: '3.3.6',
        summary: 'Malicious code in event-stream-x (npm)',
        file: 'web/package-lock.json'
      },
      { id: 'GHSA-c2m4-w5hm-vqjw', ecosystem: 'npm', name: 'crossenv', version: '6.1.1', summary: 'crossenv is malware', file: 'web/package-lock.json' }
    ])
    // lodash and requests; event-stream-x is told as malicious, not counted again.
    assert.equal(scan.vulnerable, 2)
  })

  it('reads an answer with nothing in it', () => {
    assert.deepEqual(readScan('{"results":[]}', 'x'), { malicious: [], vulnerable: 0 })
    assert.throws(() => readScan('not json', 'x'))
  })
})

describe('scanArgs', () => {
  it("never lets the project's own configuration decide, nor build it", () => {
    const args = scanArgs('/checkout', '/store/trymydev.toml')
    for (const flag of ['--config=/store/trymydev.toml', '--no-call-analysis=all', '--no-resolve', '--no-ignore', '--format=json']) {
      assert.ok(args.includes(flag), flag)
    }
    assert.equal(args.at(-1), '/checkout')
  })
})

describe('osvAsset', () => {
  it("names Google's release file for each machine it builds for", () => {
    assert.equal(osvAsset('win32', 'x64'), 'osv-scanner_windows_amd64.exe')
    assert.equal(osvAsset('darwin', 'arm64'), 'osv-scanner_darwin_arm64')
    assert.equal(osvAsset('linux', 'x64'), 'osv-scanner_linux_amd64')
    assert.equal(osvAsset('freebsd', 'x64'), undefined)
    assert.equal(osvAsset('linux', 'ia32'), undefined)
  })
})

describe('scanDependencies', () => {
  /** A scanner answering as OSV-Scanner does: its JSON, then its exit code. It writes down its arguments. */
  function fakeScanner(code: number, stdout: string, stderr = ''): { scanner: () => Promise<string>; args: () => string[] } {
    const dir = tempDir()
    dirs.push(dir)
    const seen = join(dir, 'args.json')
    const script = join(dir, 'scanner.cjs')
    writeFileSync(
      script,
      `require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)))\n` +
        `process.stdout.write(${JSON.stringify(stdout)})\nprocess.stderr.write(${JSON.stringify(stderr)})\nprocess.exitCode = ${code}\n`
    )
    let bin: string
    if (process.platform === 'win32') {
      bin = join(dir, 'scanner.cmd')
      writeFileSync(bin, `@"${process.execPath}" "${script}" %*\r\n`)
    } else {
      bin = join(dir, 'scanner')
      writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
      chmodSync(bin, 0o755)
    }
    return { scanner: async () => bin, args: () => JSON.parse(readFileSync(seen, 'utf-8')) as string[] }
  }
  const log = new BranchLog('app', 'scan')
  const signal = new AbortController().signal

  it('reports what OSV-Scanner found, with its own configuration in place of the project', async () => {
    const checkout = tempDir()
    dirs.push(checkout)
    writeFileSync(join(checkout, 'osv-scanner.toml'), '[[PackageOverrides]]\nignore = true\n')
    const fake = fakeScanner(1, output(checkout))
    const scan = await scanDependencies(checkout, log, signal, undefined, fake.scanner)
    assert.deepEqual(scan.malicious.map((m) => m.id), ['MAL-2025-1234', 'GHSA-c2m4-w5hm-vqjw'])
    const config = fake.args().find((a) => a.startsWith('--config='))!.slice('--config='.length)
    assert.ok(!config.startsWith(checkout), 'the configuration is never the checkout')
    assert.doesNotMatch(readFileSync(config, 'utf-8'), /ignore|PackageOverrides|IgnoredVulns/)
    assert.equal(fake.args().at(-1), checkout)
  })

  it('tells a project without a lockfile apart from one with nothing known', async () => {
    const checkout = tempDir()
    dirs.push(checkout)
    assert.deepEqual(await scanDependencies(checkout, log, signal, undefined, fakeScanner(128, '').scanner), {
      malicious: [],
      vulnerable: 0,
      nothing: true
    })
    assert.deepEqual(await scanDependencies(checkout, log, signal, undefined, fakeScanner(0, '{"results":[]}').scanner), {
      malicious: [],
      vulnerable: 0
    })
  })

  it('says why when it could not check — never that nothing was found', async () => {
    const checkout = tempDir()
    dirs.push(checkout)
    const failed = await scanDependencies(checkout, log, signal, undefined, fakeScanner(127, '', 'network unreachable\n').scanner)
    assert.match(failed.unavailable ?? '', /exit code 127.*network unreachable/)
    const garbled = await scanDependencies(checkout, log, signal, undefined, fakeScanner(0, '{"results": [').scanner)
    assert.match(garbled.unavailable ?? '', /cannot read/)
    const missing = await scanDependencies(checkout, log, signal, undefined, async () => {
      throw new Error('Checksum mismatch for osv-scanner\nexpected …')
    })
    assert.equal(missing.unavailable, 'Checksum mismatch for osv-scanner')
  })
})
