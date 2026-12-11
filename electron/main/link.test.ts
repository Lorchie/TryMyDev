import assert from 'node:assert/strict'
import { BrowserWindow } from 'electron'
import { createConnection } from 'node:net'
import { describe, it } from 'node:test'
import { AgentTarget, connectAgent } from '../overlay/agent'
import { Journal } from '../overlay/journal'
import { localChannel, pipeChannel } from './link'

/** An application's side of the link: one window, as inject.ts would register it. */
function setUp(): { target: AgentTarget; window: BrowserWindow } {
  const journal = new Journal({ home: 'C:\\Users\\Jerome', hostname: 'DESK-1' })
  const target = new AgentTarget({ page: 'overlay.html', preload: 'overlay.js', label: 'Modly · dev', report: { source: 'o/r', log: 'none.log' } }, journal)
  const window = new BrowserWindow({ width: 1280, height: 800, title: 'Modly' })
  ;(window as unknown as { focusedWindow: boolean }).focusedWindow = true
  target.add(window, { take: async () => undefined })
  return { target, window }
}

describe('localChannel', () => {
  it("hands a web application's requests to its target as plain calls", async () => {
    const { target, window } = setUp()
    const channel = localChannel(target)
    assert.deepEqual(await channel.request({ op: 'windows' }), [{ id: window.id, title: 'Modly', focused: true }])
    channel.close()
  })
})

describe('the pipe between TryMyDev and an application', () => {
  it('carries requests to the application and its answers back', async () => {
    const { target, window } = setUp()
    const { info, channel } = pipeChannel()
    try {
      connectAgent(info, target, () => undefined)
      assert.deepEqual(await channel.request({ op: 'windows' }), [{ id: window.id, title: 'Modly', focused: true }])
      await assert.rejects(channel.request({ op: 'cdp', window: window.id, method: 'Runtime.evaluate' }), /not a command an agent may send/)
    } finally {
      channel.close()
    }
  })

  /** Whether the pipe hangs up on a program that writes this, within a second and a half. */
  const hangsUpOn = (pipe: string, text: string): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      const socket = createConnection(pipe)
      const timer = setTimeout(() => {
        socket.destroy()
        resolve(false)
      }, 1500)
      socket.on('connect', () => socket.write(text))
      socket.on('close', () => {
        clearTimeout(timer)
        resolve(true)
      })
      socket.on('error', () => undefined)
    })

  it('hangs up on a program that does not know the secret, and still serves the application after', async () => {
    const { target, window } = setUp()
    const { info, channel } = pipeChannel()
    try {
      assert.equal(await hangsUpOn(info.pipe, 'guessed\n'), true)
      connectAgent(info, target, () => undefined)
      assert.deepEqual(await channel.request({ op: 'windows' }), [{ id: window.id, title: 'Modly', focused: true }])
    } finally {
      channel.close()
    }
  })

  it('hangs up on a program that sends more than a secret without a line break', async () => {
    const { info, channel } = pipeChannel()
    try {
      assert.equal(await hangsUpOn(info.pipe, 'x'.repeat(4096)), true)
    } finally {
      channel.close()
    }
  })

  it('refuses requests once the channel is closed', async () => {
    const { target } = setUp()
    const { info, channel } = pipeChannel()
    connectAgent(info, target, () => undefined)
    await channel.request({ op: 'journal' })
    channel.close()
    await assert.rejects(channel.request({ op: 'windows' }), /no longer connected/)
  })
})
