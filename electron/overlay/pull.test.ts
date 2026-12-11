import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { cleanup, tempDir } from '../main/testing'
import { pullChecklist, readPull, rememberPull, setCheck } from './pull'

const dir = tempDir('trymydev-pull-')
after(() => cleanup(dir))

const PULL = { number: 7, url: 'https://github.com/o/r/pull/7', title: 'Fix export', author: 'someone', body: '- [ ] Export\n- [x] Open' }

describe('pull.json', () => {
  it('treats boxes named like built-in object properties as any other', () => {
    const path = join(dir, 'names', 'pull.json')
    rememberPull(path, { ...PULL, body: '- [ ] toString\n- [ ] constructor\n- [ ] `__proto__`' })
    assert.deepEqual(pullChecklist(readPull(path)!).map((task) => task.done), [false, false, false])
    setCheck(path, '__proto__', true)
    setCheck(path, 'toString', true)
    assert.deepEqual(pullChecklist(readPull(path)!).map((task) => task.done), [true, false, true])
  })

  it('keeps the text, and the ticks across a reload from GitHub', () => {
    const path = join(dir, 'a', 'pull.json')
    rememberPull(path, PULL)
    setCheck(path, 'Export', true)
    rememberPull(path, { ...PULL, title: 'Fix export (v2)', body: '## Test\n- [ ] Export\n- [x] Open\n- [ ] New' })
    const file = readPull(path)!
    assert.equal(file.title, 'Fix export (v2)')
    assert.deepEqual(
      pullChecklist(file).map((task) => [task.key, task.done]),
      [
        ['Export', true],
        ['Open', true],
        ['New', false]
      ]
    )
  })

  it('unticks a box the author ticked', () => {
    const path = join(dir, 'b', 'pull.json')
    rememberPull(path, PULL)
    assert.equal(pullChecklist(setCheck(path, 'Open', false))[1].done, false)
  })

  it('refuses a box the text does not hold, and anything but a boolean', () => {
    const path = join(dir, 'c', 'pull.json')
    rememberPull(path, PULL)
    assert.throws(() => setCheck(path, 'Delete everything', true), /no such box/)
    assert.throws(() => setCheck(path, 'Export', 'yes'), /not a box/)
    assert.throws(() => setCheck(path, { key: 'Export' }, true), /not a box/)
    assert.deepEqual(readPull(path)!.checks, {})
  })

  it('has nothing to tick without a pull request', () => {
    assert.throws(() => setCheck(join(dir, 'none', 'pull.json'), 'Export', true), /no pull request text/)
  })

  it('reads a damaged or foreign file as none, and drops ticks that are no booleans', () => {
    const path = join(dir, 'd', 'pull.json')
    rememberPull(path, PULL)
    writeFileSync(path, '{ not json')
    assert.equal(readPull(path), undefined)
    writeFileSync(path, JSON.stringify({ number: '7' }))
    assert.equal(readPull(path), undefined)
    writeFileSync(path, JSON.stringify({ ...PULL, checks: { Export: 'yes', Open: false } }))
    assert.deepEqual(readPull(path)!.checks, { Open: false })
  })

  it('bounds what it keeps from GitHub', () => {
    const path = join(dir, 'e', 'pull.json')
    rememberPull(path, { ...PULL, title: 't'.repeat(2000), body: 'b'.repeat(200_000) })
    const saved = JSON.parse(readFileSync(path, 'utf-8')) as { title: string; body: string }
    assert.equal(saved.title.length, 500)
    assert.equal(saved.body.length, 60_000)
  })
})
