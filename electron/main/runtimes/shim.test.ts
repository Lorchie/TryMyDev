import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { corepackDir } from './shim'

describe('corepackDir', () => {
  it('gives a Node runtime without Corepack (25 and later) the one shipped beside npm', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tmd-node-'))
    try {
      assert.equal(corepackDir(join(dir, 'node.exe')), join(process.cwd(), 'node_modules', 'corepack', 'dist'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
