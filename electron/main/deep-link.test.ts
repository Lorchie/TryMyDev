import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { keepLink, linkIn, linkTarget, takeLink } from './deep-link'

const link = (url: string): string => `trymydev://open?url=${encodeURIComponent(url)}`

describe('linkTarget', () => {
  it('takes a GitHub repository, branch or pull request', () => {
    for (const url of [
      'https://github.com/excalidraw/excalidraw',
      'https://github.com/usebruno/bruno/pull/4521',
      'https://github.com/owner/project/tree/feat/my-branch',
      'https://github.com/o/r.js'
    ]) {
      assert.equal(linkTarget(link(url)), url)
    }
    assert.equal(linkTarget(link('https://github.com/o/r/')), 'https://github.com/o/r', 'a trailing slash')
    assert.equal(linkTarget(`TryMyDev://open?url=${encodeURIComponent('https://github.com/o/r')}`), 'https://github.com/o/r')
  })

  it('refuses a local folder, a network path, another host, another action and odd names', () => {
    for (const url of [
      'C:\\Users\\tester\\project',
      '\\\\host\\share\\project',
      '//host/share',
      'file:///C:/x',
      'http://github.com/o/r',
      'https://github.com.evil.example/o/r',
      'https://gitlab.com/o/r',
      'https://github.com/o/r/issues/1',
      'https://github.com/o/r/pull/0',
      'https://github.com/o/..',
      'https://github.com/o/r/tree/a/../../b',
      'https://github.com/o/r/tree//a',
      'https://github.com/o/r --gpu-launcher=calc',
      '"><img src=x onerror=alert(1)>'
    ]) {
      assert.equal(linkTarget(link(url)), undefined, url)
    }
    assert.equal(linkTarget(`trymydev://start?url=${encodeURIComponent('https://github.com/o/r')}`), undefined, 'only open')
    assert.equal(linkTarget('https://github.com/o/r'), undefined, 'not a link')
    assert.equal(linkTarget(`trymydev://open?url=${'a'.repeat(2_000)}`), undefined)
  })

  it('finds the link among arguments and hands it over once', () => {
    const argv = ['TryMyDev.exe', '--allow-file-access', link('https://github.com/o/r/pull/3')]
    assert.equal(linkIn(argv), 'https://github.com/o/r/pull/3')
    assert.equal(linkIn(['TryMyDev.exe', '--start=o/r@main']), undefined)
    assert.equal(keepLink(linkIn(argv)), true)
    assert.equal(keepLink(undefined), false)
    assert.equal(takeLink(), 'https://github.com/o/r/pull/3')
    assert.equal(takeLink(), undefined)
  })
})
