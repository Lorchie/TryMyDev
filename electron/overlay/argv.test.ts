import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { splitOwnArguments } from './argv'

describe('splitOwnArguments', () => {
  const inject = process.platform === 'win32' ? 'C:\\TryMyDev\\out\\main\\inject.js' : '/opt/trymydev/out/main/inject.js'

  it("leaves the application the command line it would have without TryMyDev (wav2bar's strict arguments)", () => {
    const { argv, own } = splitOwnArguments(['electron', '-r', inject, '/b/key', '--user-data-dir=/data', '--verbose'], inject)
    assert.deepEqual(argv, ['electron', '/b/key', '--verbose'])
    assert.deepEqual(own, ['-r', inject, '--user-data-dir=/data'])
  })

  it("keeps the application's own preloads and a second data folder", () => {
    const line = ['electron', '-r', 'other.js', '/b/key', '--user-data-dir=/data', '--user-data-dir=/again']
    const { argv, own } = splitOwnArguments(line, inject)
    assert.deepEqual(argv, ['electron', '-r', 'other.js', '/b/key', '--user-data-dir=/again'])
    assert.deepEqual(own, ['--user-data-dir=/data'])
  })
})
