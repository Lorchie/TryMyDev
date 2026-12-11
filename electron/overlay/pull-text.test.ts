import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { checklist, parseInline, parsePullText, plain, safeHref, githubImage } from './pull-text'

const TEMPLATE = `<!-- Describe your change. Do not remove this comment:
- [ ] a box in a comment -->
## What it does

Fixes the **mesh transform** when exporting.
See #364 and https://github.com/o/r/issues/1.

## How to test

- [x] Open a mesh
- [ ] Rotate it, then **export** as \`.glb\`
  and reopen the file
- [ ] Export twice
- [ ] Export twice

1. First
   - nested

\`\`\`
- [ ] not a box in code
<script>alert(1)</script>
\`\`\`
`

describe('parsePullText', () => {
  it('reads headings, paragraphs, items and code, and drops HTML comments', () => {
    const blocks = parsePullText(TEMPLATE)
    assert.deepEqual(
      blocks.map((block) => block.kind),
      ['heading', 'paragraph', 'heading', 'item', 'item', 'item', 'item', 'item', 'item', 'code']
    )
    assert.ok(!JSON.stringify(blocks).includes('a box in a comment'))
  })

  it('finds every box, outside code, with the author\'s ticks', () => {
    assert.deepEqual(checklist(parsePullText(TEMPLATE)), [
      { key: 'Open a mesh', text: 'Open a mesh', done: true },
      {
        key: 'Rotate it, then export as .glb',
        text: 'Rotate it, then export as .glb and reopen the file',
        done: false
      },
      { key: 'Export twice', text: 'Export twice', done: false },
      { key: 'Export twice (2)', text: 'Export twice', done: false }
    ])
  })

  it("lets the tester's ticks win over the text's", () => {
    const tasks = checklist(parsePullText(TEMPLATE), { 'Open a mesh': false, 'Export twice (2)': true })
    assert.deepEqual(
      tasks.map((task) => task.done),
      [false, false, false, true]
    )
  })

  it('keeps a box ticked when the author edits the text around it', () => {
    const before = checklist(parsePullText('- [ ] Export twice'))
    const after = checklist(parsePullText('## Tests\n\nNew line.\n\n* [ ] Export twice\n* [ ] Something new'), { [before[0].key]: true })
    assert.equal(after[0].done, true)
    assert.equal(after[1].done, false)
  })

  it('keeps ordered markers and depth', () => {
    const items = parsePullText('1. First\n   - nested').filter((block) => block.kind === 'item')
    assert.deepEqual(
      items.map((item) => item.kind === 'item' && [item.ordered, item.depth]),
      [
        ['1.', 0],
        [undefined, 1]
      ]
    )
  })

  it('never draws HTML: images become links, other tags go and their text stays', () => {
    const [block] = parsePullText(
      '<img width="963" alt="test_original" src="https://github.com/user-attachments/assets/91" /> <b onclick="x()">bold</b><br>next'
    )
    assert.equal(block.kind, 'paragraph')
    assert.deepEqual(block.kind === 'paragraph' && block.content, [
      { kind: 'image', src: 'https://github.com/user-attachments/assets/91', alt: 'test_original' },
      { kind: 'text', text: ' bold\nnext' }
    ])
  })

  it('drops an image whose address is no web page, and a paragraph of tags alone', () => {
    assert.deepEqual(parsePullText('<details>\n<summary>\n\n<img src=x onerror=alert(1)>\n\n</details>'), [])
    assert.deepEqual(parsePullText('<img src="javascript:alert(1)">'), [])
  })

  it('keeps angle brackets that are no HTML', () => {
    const [block] = parsePullText('Returns Array<string> when a < b > c')
    assert.equal(block.kind === 'paragraph' && plain(block.content), 'Returns Array<string> when a < b > c')
  })

  it('reads Windows line ends and quotes', () => {
    const blocks = parsePullText('> quoted\r\n> again\r\n\r\ntext')
    assert.deepEqual(
      blocks.map((block) => block.kind),
      ['quote', 'paragraph']
    )
  })

  it('reads an empty description as nothing', () => {
    assert.deepEqual(parsePullText(''), [])
    assert.deepEqual(parsePullText('<!-- only the template -->\n'), [])
  })
})

describe('parseInline', () => {
  it('reads a text full of unclosed marks quickly: a stranger could freeze the window with one', () => {
    for (const text of ['_a '.repeat(20_000), '~~a '.repeat(15_000), '** a '.repeat(12_000), '` a '.repeat(15_000)]) {
      const start = performance.now()
      parsePullText(text)
      assert.ok(performance.now() - start < 500, `${text.slice(0, 4)}… took ${Math.round(performance.now() - start)} ms`)
    }
  })

  it('reads hostile lines of 60,000 characters quickly, whatever marks they repeat', () => {
    // Under the 60,000 characters a description is cut to: the end of each line is what makes it hostile.
    const n = 59_990
    const texts = {
      heading: `# x${' '.repeat(n)}y`,
      headingHashes: `# ${'# '.repeat(n / 2)}y`,
      brackets: '['.repeat(n),
      images: '!['.repeat(n / 2),
      imageTargets: '![a]('.repeat(n / 5),
      linkTargets: '[a]('.repeat(n / 4),
      linkTitles: '[a](b "'.repeat(n / 7),
      closedLabels: '[a]'.repeat(n / 3),
      tasks: '- ['.repeat(n / 3),
      stars: '*'.repeat(n),
      emphasis: '*a'.repeat(n / 2),
      strong: '**a'.repeat(n / 3),
      underscores: '_'.repeat(n),
      ticks: '`a'.repeat(n / 2),
      tildes: '~~a'.repeat(n / 3),
      angles: '<a'.repeat(n / 2),
      tag: `<img ${'src=a'.repeat(n / 5)}>`,
      hashes: '#'.repeat(n),
      spaces: `${' '.repeat(n)}x`,
      pipes: '|'.repeat(n),
      quotes: '> '.repeat(n / 2),
      rule: `-${' -'.repeat(n / 2)}x`,
      item: `-${' '.repeat(n)}x`,
      address: `https://${'a.'.repeat(n / 2)}`,
      nested: Array.from({ length: 4000 }, (_, i) => `${' '.repeat(i % 40)}- [ ] [${'a'.repeat(8)}`).join('\n')
    }
    for (const [name, text] of Object.entries(texts)) {
      const start = performance.now()
      parsePullText(text)
      const took = performance.now() - start
      assert.ok(took < 500, `${name} took ${Math.round(took)} ms`)
    }
  })

  it('reads a heading with its closing marks, and keeps a # inside its words', () => {
    assert.deepEqual(parsePullText('## Fix C# parsing ##  '), [{ kind: 'heading', level: 2, content: [{ kind: 'text', text: 'Fix C# parsing' }] }])
    assert.deepEqual(parsePullText('# Issue #12'), [{ kind: 'heading', level: 1, content: [{ kind: 'text', text: 'Issue #12' }] }])
    assert.deepEqual(parsePullText('### ###'), [{ kind: 'heading', level: 3, content: [] }])
    assert.deepEqual(parsePullText('#nospace'), [{ kind: 'paragraph', content: [{ kind: 'text', text: '#nospace' }] }])
  })

  it('still reads links and images up to their bounds', () => {
    const src = `https://github.com/user-attachments/assets/${'a'.repeat(300)}`
    assert.deepEqual(parseInline(`![shot](${src} "title") [x](https://e.org)`), [
      { kind: 'image', src, alt: 'shot' },
      { kind: 'text', text: ' ' },
      { kind: 'link', href: 'https://e.org/', children: [{ kind: 'text', text: 'x' }] }
    ])
  })

  it('still reads a long bold span', () => {
    const words = 'word '.repeat(150).trim()
    assert.deepEqual(parseInline(`**${words}**`), [{ kind: 'strong', children: [{ kind: 'text', text: words }] }])
  })

  it('reads code, emphasis, strikethrough and links', () => {
    assert.deepEqual(parseInline('a `x*y` **b** *c* ~~d~~ [e](https://e.org)'), [
      { kind: 'text', text: 'a ' },
      { kind: 'code', text: 'x*y' },
      { kind: 'text', text: ' ' },
      { kind: 'strong', children: [{ kind: 'text', text: 'b' }] },
      { kind: 'text', text: ' ' },
      { kind: 'em', children: [{ kind: 'text', text: 'c' }] },
      { kind: 'text', text: ' ' },
      { kind: 'del', children: [{ kind: 'text', text: 'd' }] },
      { kind: 'text', text: ' ' },
      { kind: 'link', href: 'https://e.org/', children: [{ kind: 'text', text: 'e' }] }
    ])
  })

  it('never makes a link of an address a browser would not open as a page', () => {
    for (const href of ['javascript:alert(1)', 'file:///C:/Windows', 'vscode://x', 'data:text/html,x']) {
      assert.equal(safeHref(href), undefined, href)
      assert.ok(!parseInline(`[x](${href})`).some((part) => part.kind === 'link'), href)
    }
  })

  it('reads an image as an image, and a video as a link', () => {
    assert.deepEqual(parseInline('![shot](https://github.com/user-attachments/assets/1)'), [
      { kind: 'image', src: 'https://github.com/user-attachments/assets/1', alt: 'shot' }
    ])
    assert.deepEqual(parseInline('<video src="https://github.com/user-attachments/assets/2">'), [
      { kind: 'link', href: 'https://github.com/user-attachments/assets/2', children: [{ kind: 'text', text: '🎞 video' }] }
    ])
  })

  it('draws images from GitHub only', () => {
    assert.equal(githubImage('https://github.com/user-attachments/assets/1'), true)
    assert.equal(githubImage('https://github.com/lightningpixel/modly/assets/9/shot.png'), true)
    assert.equal(githubImage('https://private-user-images.githubusercontent.com/1/x.png?jwt=a'), true)
    assert.equal(githubImage('https://github.com/login'), false)
    assert.equal(githubImage('http://user-images.githubusercontent.com/1.png'), false)
    assert.equal(githubImage('https://githubusercontent.com.evil.example/1.png'), false)
    assert.equal(githubImage('https://example.com/track.png'), false)
  })

  it('links bare addresses without their closing punctuation', () => {
    assert.deepEqual(parseInline('see https://x.org/a.'), [
      { kind: 'text', text: 'see ' },
      { kind: 'link', href: 'https://x.org/a', children: [{ kind: 'text', text: 'https://x.org/a' }] },
      { kind: 'text', text: '.' }
    ])
  })

  it('leaves underscores inside words alone', () => {
    assert.deepEqual(parseInline('my_snake_case name'), [{ kind: 'text', text: 'my_snake_case name' }])
  })
})
