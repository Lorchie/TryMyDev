import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CLIENTS, clientConfig, isClient, testerPhrase } from './external'

const token = 'tok_123'

describe('external clients', () => {
  it('gives every client a configuration carrying the token', () => {
    for (const client of CLIENTS) {
      const text = clientConfig(client.id, token)
      assert.match(text, /tok_123/, client.id)
      if (text.startsWith('{')) assert.doesNotThrow(() => JSON.parse(text), client.id)
    }
  })

  it('writes a Codex config.toml table with the address and header', () => {
    const lines = clientConfig('codex', token).split('\n')
    assert.equal(lines[0], '[mcp_servers.trymydev]')
    assert.match(lines[1], /^url = "http:\/\/127\.0\.0\.1:\d+\/mcp"$/)
    assert.equal(lines[2], 'http_headers = { Authorization = "Bearer tok_123" }')
  })

  it('knows its clients only', () => {
    assert.ok(isClient('codex'))
    assert.ok(!isClient('ollama'))
  })

  it('asks the AI to test through the window only', () => {
    const phrase = testerPhrase('owner/repo@main', 'check the import')
    assert.match(phrase, /test owner\/repo@main: check the import\./)
    assert.match(phrase, /Do not read, search or open the project files\./)
    assert.match(phrase, /check[\s\S]*report[\s\S]*finish_report/)
  })
})
