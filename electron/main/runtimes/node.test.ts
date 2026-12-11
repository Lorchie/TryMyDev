import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { runtimeDir } from '../paths'
import { cleanup, platformSlug, useUserData } from '../testing'
import { cachedNode, satisfies } from './node'

let data: string
before(() => {
  data = useUserData()
})
after(() => cleanup(data))

function install(version: string, complete = true): void {
  const dir = runtimeDir('node', `node-${version}-${platformSlug}`)
  mkdirSync(dir, { recursive: true })
  if (!complete) return
  const bin = process.platform === 'win32' ? join(dir, 'node.exe') : join(dir, 'bin', 'node')
  mkdirSync(dirname(bin), { recursive: true })
  writeFileSync(bin, '')
}

const id = (version: string): string => `node-${version}-${platformSlug}`

describe('cachedNode', () => {
  it('finds nothing in an empty store', () => {
    assert.equal(cachedNode(), null)
    assert.equal(cachedNode('20'), null)
  })

  it('serves the shipped version for no request, its major line and ranges it satisfies', () => {
    install('22.23.2')
    for (const request of [undefined, '22', '22.x', 'v22.23.2', '>=18', '>= 20.0.0', '*', 'lts/*', '>=18.13.0 <=22.x.x', '^18 || ^20 || ^22', '18 - 22']) {
      assert.equal(cachedNode(request)?.id, id('22.23.2'), String(request))
    }
  })

  it('takes an exact version as it is', () => {
    assert.equal(cachedNode('20.19.5'), null)
  })

  it('takes the newest installed release of another major line, never its x.0.0', () => {
    install('20.1.0')
    install('20.9.0')
    install('20.19.5')
    assert.equal(cachedNode('20')?.id, id('20.19.5'))
    assert.equal(cachedNode('^20.17.0')?.id, id('20.19.5'))
    assert.equal(cachedNode('>=18 <21')?.id, id('20.19.5'), 'a bounded range names the newest line it allows')
    assert.equal(cachedNode('^18.18.0 || ^20.9.0')?.id, id('20.19.5'))
    assert.equal(cachedNode('<20 >=18'), null, 'Node 18, not the 20 written first')
  })

  it('takes a later release of the shipped line when the range asks for it', () => {
    assert.equal(cachedNode('>=22.23.5'), null, 'the shipped 22.23.2 is too old: material-ui')
    install('22.24.0')
    assert.equal(cachedNode('>=22.23.5')?.id, id('22.24.0'))
    assert.equal(cachedNode('22')?.id, id('22.23.2'), 'a range the shipped one meets keeps it')
  })

  it('skips a release whose download never completed', () => {
    install('24.1.0')
    install('24.2.0', false)
    assert.equal(cachedNode('24')?.id, id('24.1.0'))
  })

  it('ignores the staging folder of an interrupted extraction', () => {
    mkdirSync(runtimeDir('node', `${id('26.0.0')}.incoming`), { recursive: true })
    assert.equal(cachedNode('26'), null)
  })
})

describe('satisfies', () => {
  it('reads the ranges package.json engines use', () => {
    const yes: [string, string][] = [
      ['22.23.2', '>=18.13.0 <=22.x.x'],
      ['22.23.2', '^20.19.0 || >=22.12.0'],
      ['22.23.2', '~22.23'],
      ['22.23.2', '22.x'],
      ['22.23.2', '>= 20 < 23'],
      ['0.2.5', '^0.2.3'],
      ['22.23.2', '16 - 22']
    ]
    const no: [string, string][] = [
      ['22.23.2', '>=18 <22'],
      ['22.23.2', '^20.17.0'],
      ['22.23.2', '~22.24'],
      ['22.23.2', '>22'],
      ['0.3.0', '^0.2.3'],
      ['22.23.2', 'not a range']
    ]
    for (const [v, r] of yes) assert.equal(satisfies(v, r), true, `${v} ${r}`)
    for (const [v, r] of no) assert.equal(satisfies(v, r), false, `${v} ${r}`)
  })
})
