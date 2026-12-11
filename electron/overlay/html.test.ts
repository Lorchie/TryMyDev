import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CSP, esc, image, link, prose } from './html'

describe('report pages', () => {
  it('escapes every character that could open markup or leave an attribute', () => {
    assert.equal(esc(`<img src=x onerror="a('b')">&`), '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;')
  })

  it('draws paragraphs, lists and bold, and leaves any HTML as text', () => {
    assert.equal(prose('One\nline two\n\nThree'), '<p>One<br>line two</p><p>Three</p>')
    assert.equal(prose('- a\n- **b**'), '<ul><li>a</li><li><strong>b</strong></li></ul>')
    assert.equal(prose('1. first\n2) second'), '<ol><li>first</li><li>second</li></ol>')
    assert.equal(prose('<script>alert(1)</script> **<b>x</b>**'), '<p>&lt;script&gt;alert(1)&lt;/script&gt; <strong>&lt;b&gt;x&lt;/b&gt;</strong></p>')
    assert.equal(prose('** not bold **'), '<p>** not bold **</p>')
  })

  it('embeds a PNG only as base64 data', () => {
    assert.equal(image('iVBORw0KGgo=', 'a "screen"'), '<img src="data:image/png;base64,iVBORw0KGgo=" alt="a &quot;screen&quot;">')
    assert.equal(image('x" onerror="alert(1)', 'shot'), '')
    assert.equal(image(undefined, 'shot'), '')
  })

  it('links web addresses only, and never lets one out of its attribute', () => {
    assert.equal(link('https://github.com/o/r', 'repo'), '<a href="https://github.com/o/r" rel="noreferrer">repo</a>')
    assert.equal(link('https://x/"onmouseover="alert(1)', 'x'), '<a href="https://x/&quot;onmouseover=&quot;alert(1)" rel="noreferrer">x</a>')
    for (const url of ['javascript:alert(1)', 'file:///C:/Windows/calc.exe', 'ms-settings:', ' https://x']) {
      assert.equal(link(url, '<x>'), '&lt;x&gt;', url)
    }
  })

  it('allows no script and no remote resource', () => {
    assert.match(CSP, /default-src 'none'/)
    assert.doesNotMatch(CSP, /script-src|https?:/)
  })
})
