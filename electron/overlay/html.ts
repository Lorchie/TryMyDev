/**
 * Self-contained report pages: no script, styles inline, images as base64 PNG, every text
 * escaped. Here rather than in main/, since bug reports are also written inside tested applications.
 */

export const esc = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

/** Escaped first, so `**bold**` is the only markup that can come out. */
const inline = (text: string): string => esc(text).replace(/\*\*(\S(?:.*?\S)?)\*\*/g, '<strong>$1</strong>')

/** Paragraphs, lists and bold, nothing more: the text is shown, never interpreted. */
export const prose = (text: string): string => {
  const blocks = text.trim().split(/\n\s*\n/)
  return blocks
    .map((block) => {
      const lines = block.split('\n').map((l) => l.trim()).filter(Boolean)
      if (lines.length === 0) return ''
      const item = /^(?:[-*•]|\d+[.)])\s+/
      if (lines.every((l) => item.test(l))) {
        const tag = /^\d/.test(lines[0]) ? 'ol' : 'ul'
        return `<${tag}>${lines.map((l) => `<li>${inline(l.replace(item, ''))}</li>`).join('')}</${tag}>`
      }
      return `<p>${lines.map(inline).join('<br>')}</p>`
    })
    .join('')
}

export const image = (png: string | undefined, alt: string): string =>
  png && /^[A-Za-z0-9+/=]+$/.test(png) ? `<img src="data:image/png;base64,${png}" alt="${esc(alt)}">` : ''

/** Web addresses only: a link never starts a program. */
export const link = (url: string, text: string): string =>
  /^https?:\/\//i.test(url) ? `<a href="${esc(url)}" rel="noreferrer">${esc(text)}</a>` : esc(text)

export const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`

export const STYLE = `
:root{--bg:#f6f7f9;--card:#fff;--text:#1b1d24;--muted:#5d6270;--line:#e2e4ea;--pass:#1a7f4b;--fail:#c4321c;--block:#9a6700;--accent:#4f46e5;--code:#f0f1f4}
@media (prefers-color-scheme:dark){:root{--bg:#12131a;--card:#1b1d26;--text:#e8e9ee;--muted:#9da2b0;--line:#2c2f3b;--pass:#4cc38a;--fail:#ff6b55;--block:#e3b341;--accent:#8b85ff;--code:#22252f}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:960px;margin:0 auto;padding:32px 16px 64px}h1{font-size:26px;margin:0 0 4px}h2{font-size:19px;margin:36px 0 12px}h3{font-size:16px;margin:0}
a{color:var(--accent)}.meta{color:var(--muted);margin:0 0 20px}.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px 20px;margin:0 0 14px}
.verdict{display:flex;flex-wrap:wrap;gap:12px;align-items:center}.verdict strong{font-size:18px;margin-right:auto}
.pill{display:inline-block;border-radius:999px;padding:2px 10px;font-size:13px;font-weight:600;border:1px solid currentColor}
.passed{color:var(--pass)}.failed,.critical{color:var(--fail)}.blocked,.major{color:var(--block)}.minor{color:var(--muted)}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{text-align:left;vertical-align:top;padding:9px 12px;border-bottom:1px solid var(--line)}th{color:var(--muted);font-weight:600;font-size:13px}
tr:last-child td{border-bottom:0}.bug header{display:flex;gap:10px;align-items:baseline;margin-bottom:10px}
dl{display:grid;grid-template-columns:max-content 1fr;gap:6px 14px;margin:10px 0}dt{color:var(--muted)}dd{margin:0}
img{display:block;max-width:100%;max-height:560px;width:auto;border:1px solid var(--line);border-radius:8px;margin:12px 0 0}
pre{background:var(--code);border-radius:8px;padding:12px;overflow:auto;font:12.5px/1.45 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-word}
ul.errors{margin:8px 0 0;padding-left:18px;font-family:ui-monospace,Consolas,monospace;font-size:13px}details summary{cursor:pointer;color:var(--muted)}
.error{color:var(--fail)}ul.tasks{list-style:none;padding-left:4px}footer{color:var(--muted);font-size:13px;margin-top:40px}p{margin:0 0 8px}ul,ol{margin:0 0 8px;padding-left:22px}
`
