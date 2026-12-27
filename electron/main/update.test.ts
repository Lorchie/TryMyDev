import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import { after, before, beforeEach, describe, it } from 'node:test'
import { readJson } from './fsx'
import { updatePath } from './paths'
import { setPreference } from './settings'
import { cleanup, useUserData } from './testing'
import { availableUpdate, installerFor, newer, postponeUpdate, releasedVersion } from './update'

const DAY = 24 * 60 * 60_000
const NOW = 1_800_000_000_000
const installer = installerFor(process.platform, process.arch)
const release = (tag: string): unknown => ({ tag_name: tag, assets: installer ? [{ name: installer, state: 'uploaded' }] : [] })

let data: string
let calls: string[] = []
let answer: () => Response
const realFetch = globalThis.fetch

before(() => {
  data = useUserData()
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(String(input))
    return answer()
  }) as typeof fetch
})
beforeEach(() => {
  rmSync(updatePath(), { force: true })
  calls = []
  answer = () => Response.json(release('v0.5.0'))
})
after(async () => {
  globalThis.fetch = realFetch
  await cleanup(data)
})

const check = (now = NOW, current = '0.4.0'): ReturnType<typeof availableUpdate> => availableUpdate({ ask: true, now, current })

describe('newer', () => {
  it('compares numbers, not text, and takes nothing it cannot read', () => {
    assert.ok(newer('0.10.0', '0.9.9'))
    assert.ok(newer('1.0.0', '0.99.99'))
    assert.ok(!newer('0.4.0', '0.4.0'))
    assert.ok(!newer('0.3.9', '0.4.0'))
    assert.ok(!newer('0.5.0-beta', '0.4.0'))
    assert.ok(!newer('0.5.0', 'unknown'))
  })
})

describe('releasedVersion', () => {
  it('waits for the installer of this system', () => {
    const files = (state: string): unknown => ({ tag_name: 'v0.5.0', assets: [{ name: 'TryMyDev-Setup.exe', state }] })
    assert.equal(releasedVersion(files('uploaded'), 'TryMyDev-Setup.exe'), '0.5.0')
    assert.equal(releasedVersion(files('starter'), 'TryMyDev-Setup.exe'), undefined, 'still uploading')
    assert.equal(releasedVersion(files('uploaded'), 'TryMyDev.AppImage'), undefined)
    assert.equal(releasedVersion({ tag_name: 'v0.5.0', assets: [] }, undefined), '0.5.0', 'an Intel Mac gets the page')
    assert.equal(releasedVersion({ tag_name: 'v0.5.0"><b>' }, undefined), undefined)
    assert.equal(releasedVersion(null, undefined), undefined)
  })
})

describe('availableUpdate', () => {
  it('tells a newer version, asking once a day', async () => {
    const update = await check()
    assert.equal(update?.version, '0.5.0')
    assert.equal(update?.current, '0.4.0')
    assert.ok(update?.download.startsWith('https://github.com/Lorchie/TryMyDev/releases/latest'))
    assert.equal((await check(NOW + DAY - 1))?.version, '0.5.0', 'from the last answer')
    assert.equal(calls.length, 1)
    await check(NOW + DAY)
    assert.equal(calls.length, 2)
  })

  it('says nothing once it is installed', async () => {
    assert.equal(await check(NOW, '0.5.0'), null)
  })

  it('stays quiet for a day after "Later"', async () => {
    await check()
    postponeUpdate(NOW)
    assert.equal(await check(NOW + DAY - 1), null)
    assert.equal((await check(NOW + DAY))?.version, '0.5.0')
  })

  it('shows no error offline or refused, and asks again at the next start', async () => {
    answer = () => { throw new Error('offline') }
    assert.equal(await check(), null)
    answer = () => new Response('', { status: 403 })
    assert.equal(await check(), null)
    assert.equal(readJson<{ checkedAt?: number }>(updatePath(), {}).checkedAt, undefined)
    answer = () => Response.json(release('v0.5.0'))
    assert.equal((await check())?.version, '0.5.0')
  })

  it('asks nothing when switched off, nor unpackaged', async () => {
    setPreference('updates', false)
    try {
      assert.equal(await check(), null)
    } finally {
      setPreference('updates', true)
    }
    assert.equal(await availableUpdate({ now: NOW, current: '0.4.0' }), null)
    assert.equal(calls.length, 0)
    assert.ok(!existsSync(updatePath()))
  })
})
