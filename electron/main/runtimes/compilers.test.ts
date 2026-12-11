import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { runtimeDir } from '../paths'
import { cleanup, useUserData } from '../testing'
import { cachedRust } from './compilers'

describe('compilers', () => {
  const data = useUserData()
  after(() => cleanup(data))

  it("puts Rust on a branch's PATH only once the tester installed it, with its homes in the store", () => {
    assert.equal(cachedRust(), undefined)
    const bin = join(runtimeDir('rust', 'cargo'), 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, process.platform === 'win32' ? 'cargo.exe' : 'cargo'), '')
    assert.deepEqual(cachedRust(), {
      pathDir: bin,
      env: { RUSTUP_HOME: runtimeDir('rust', 'rustup'), CARGO_HOME: runtimeDir('rust', 'cargo') }
    })
  })
})
