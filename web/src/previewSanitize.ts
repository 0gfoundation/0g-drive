// HTML and SVG preview sanitizers and MIME classification helpers.
// HTML and SVG previews render inside sandbox="" srcDoc iframes with an
// opaque origin and a network-blocking CSP rather than same-origin blob: URLs.

export const PREVIEW_MAX_BYTES = 100 * 1024 * 1024
const TEXT_MAX_BYTES = 2 * 1024 * 1024
const TEXT_EXTS = [
  'txt', 'md', 'csv', 'json', 'log', 'yml', 'yaml', 'toml', 'xml', 'ini',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'py', 'rs', 'go', 'c', 'h', 'cpp', 'java',
  'sh', 'css', 'sql', 'sol',
]
const HTML_EXTS = ['html', 'htm', 'xhtml']
const MARKDOWN_EXTS = ['md', 'markdown']
const SAFE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
])

export type PreviewKind = 'image' | 'svg' | 'video' | 'audio' | 'pdf' | 'html' | 'markdown' | 'text' | 'none'

export function normalizeMime(mime: string | undefined | null): string {
  if (!mime) return ''
  const semi = mime.indexOf(';')
  const base = semi >= 0 ? mime.slice(0, semi) : mime
  return base.trim().toLowerCase()
}

export function isSvgMime(mime: string | undefined | null): boolean {
  return normalizeMime(mime) === 'image/svg+xml'
}

export function previewKind(meta: { name: string; mime: string; size: number }, data?: Uint8Array): PreviewKind {
  const ext = meta.name.split('.').pop()?.toLowerCase() ?? ''
  const m = normalizeMime(meta.mime)
  if (m === 'image/svg+xml' || ext === 'svg') return 'svg'
  if (SAFE_IMAGE_MIMES.has(m)) return 'image'
  if (m.startsWith('video/')) return 'video'
  if (m.startsWith('audio/')) return 'audio'
  if (m === 'application/pdf' || ext === 'pdf') {
    if (!data) return 'pdf'
    const head = new TextDecoder().decode(data.subarray(0, 5))
    return head === '%PDF-' ? 'pdf' : 'none'
  }
  if ((m === 'text/html' || HTML_EXTS.includes(ext)) && meta.size <= TEXT_MAX_BYTES) return 'html'
  if ((m === 'text/markdown' || MARKDOWN_EXTS.includes(ext)) && meta.size <= TEXT_MAX_BYTES) return 'markdown'
  if ((m.startsWith('text/') || m.includes('json') || TEXT_EXTS.includes(ext)) && meta.size <= TEXT_MAX_BYTES) {
    return 'text'
  }
  return 'none'
}

export function canPreview(meta: { name: string; mime: string; size: number }): boolean {
  return meta.size <= PREVIEW_MAX_BYTES && previewKind(meta) !== 'none'
}

export const HTML_PREVIEW_CSP =
  "default-src 'none'; img-src data:; media-src data:; font-src data:; style-src 'unsafe-inline'; form-action 'none'"

export const SVG_PREVIEW_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'"

const FORBIDDEN_SVG_TAGS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'applet',
  'meta',
  'base',
  'link',
  'animate',
  'animatemotion',
  'animatetransform',
  'set',
  'handler',
  'listener',
])

const FORBIDDEN_HTML_TAGS = new Set([
  ...FORBIDDEN_SVG_TAGS,
  'noscript',
  'frame',
  'frameset',
])

const SVG_FRAGMENT_HREF_TAGS = new Set([
  'use',
  'lineargradient',
  'radialgradient',
  'pattern',
  'textpath',
  'mpath',
  'filter',
  'tref',
])

const SVG_RASTER_HREF_TAGS = new Set(['image', 'feimage'])

const DANGEROUS_SVG_TAGS =
  /<(script|foreignObject|iframe|object|embed|applet|meta|base|link|animate|animateMotion|animateTransform|set|handler|listener)\b[^>]*>[\s\S]*?<\/\1\s*>|<\/?(script|foreignObject|iframe|object|embed|applet|meta|base|link|animate|animateMotion|animateTransform|set|handler|listener)\b[^>]*\/?>/gi
const DANGEROUS_ATTR = /\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi
const DANGEROUS_URL_ATTR = /\s+((?:xlink:)?href|src|action|formaction)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi
const ANCHOR_HREF_ATTR = /(<(?:a|area)\b[^>]*?)\s+(?:xlink:)?href\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi
const CDATA_SECTION = /<!\[CDATA\[[\s\S]*?\]\]>/gi

function stripUntilStable(input: string, transform: (s: string) => string): string {
  let cur = input
  for (let pass = 0; pass < 8; pass++) {
    const next = transform(cur)
    if (next === cur) break
    cur = next
  }
  return cur
}

function isLocalFragmentHref(raw: string): boolean {
  return /^#[A-Za-z0-9_.:-]+$/.test(raw.trim())
}

function isSafeSvgRasterHref(raw: string): boolean {
  const trimmed = raw.trim()
  if (isLocalFragmentHref(trimmed)) return true
  return /^data:image\/(png|jpeg|jpg|gif|webp|avif);base64,/i.test(trimmed)
}

function sanitizeCssText(css: string): string {
  return css
    .replace(/@import\b[^;]*;?/gi, '')
    .replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (_m, _q: string, target: string) =>
      isLocalFragmentHref(target) ? `url(${target.trim()})` : 'none'
    )
}

function removeCdataNodes(root: Node): void {
  const children = Array.from(root.childNodes)
  for (const child of children) {
    if (child.nodeType === 4) {
      child.parentNode?.removeChild(child)
    } else if (child.childNodes.length > 0) {
      removeCdataNodes(child)
    }
  }
}

/**
 * Strip active content, external resource references, CDATA sections, and
 * navigation attributes from SVG markup for sandbox="" srcDoc preview.
 * Fails closed to empty markup on XML parse errors in the browser.
 */
export function sanitizeSvgMarkup(source: string): string {
  const strippedHead = source
    .replace(/^\uFEFF/, '')
    .replace(CDATA_SECTION, '')
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')

  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(strippedHead, 'image/svg+xml')
      const root = doc.documentElement
      const hasParseError =
        !root ||
        (root.localName || root.tagName).toLowerCase() !== 'svg' ||
        doc.getElementsByTagName('parsererror').length > 0 ||
        (typeof doc.getElementsByTagNameNS === 'function' &&
          doc.getElementsByTagNameNS('*', 'parsererror').length > 0)
      if (hasParseError) return ''

      removeCdataNodes(root)
      const elements = [root, ...Array.from(root.getElementsByTagName('*'))]
      for (const el of elements) {
        const tag = (el.localName || el.tagName).toLowerCase()
        if (FORBIDDEN_SVG_TAGS.has(tag)) {
          el.remove()
          continue
        }
        for (const attr of Array.from(el.attributes)) {
          const name = attr.name.toLowerCase()
          const local = (attr.localName || attr.name).toLowerCase()
          if (name.startsWith('on') || local.startsWith('on')) {
            el.removeAttribute(attr.name)
            continue
          }
          if (name === 'style') {
            el.setAttribute(attr.name, sanitizeCssText(attr.value))
            continue
          }
          if (
            name === 'href' ||
            name === 'xlink:href' ||
            local === 'href' ||
            name === 'src' ||
            name === 'action' ||
            name === 'formaction'
          ) {
            const allow =
              (SVG_RASTER_HREF_TAGS.has(tag) && isSafeSvgRasterHref(attr.value)) ||
              (SVG_FRAGMENT_HREF_TAGS.has(tag) && isLocalFragmentHref(attr.value))
            if (!allow) el.removeAttribute(attr.name)
          }
        }
        if (tag === 'style' && el.textContent) {
          el.textContent = sanitizeCssText(el.textContent)
        }
      }
      return new XMLSerializer().serializeToString(root)
    } catch {
      return ''
    }
  }

  let cleaned = stripUntilStable(strippedHead, (s) =>
    s
      .replace(CDATA_SECTION, '')
      .replace(DANGEROUS_SVG_TAGS, '')
      .replace(DANGEROUS_ATTR, '')
      .replace(ANCHOR_HREF_ATTR, '$1')
      .replace(DANGEROUS_URL_ATTR, (_full, attr: string, dq?: string, sq?: string, bare?: string) => {
        const value = dq ?? sq ?? bare ?? ''
        if (isSafeSvgRasterHref(value)) {
          return ` ${attr}="${value.replace(/"/g, '&quot;')}"`
        }
        return ''
      })
  )
  cleaned = sanitizeCssText(cleaned)
  return cleaned
}

export function inertSvgDocument(source: string): string {
  const svg = sanitizeSvgMarkup(source)
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${SVG_PREVIEW_CSP}">
<style>
html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; }
body { display: grid; place-items: center; }
svg { max-width: 100%; max-height: 100%; width: auto; height: auto; display: block; }
</style>
</head>
<body>${svg}</body>
</html>`
}

/** Make an HTML document inert for sandbox="" srcDoc preview. */
export function inertHtml(source: string): string {
  const withoutCdata = source.replace(CDATA_SECTION, '')

  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(withoutCdata, 'text/html')
    removeCdataNodes(doc)
    for (const el of Array.from(doc.getElementsByTagName('*'))) {
      const tag = (el.localName || el.tagName).toLowerCase()
      if (FORBIDDEN_HTML_TAGS.has(tag)) {
        el.remove()
        continue
      }
      if (tag === 'a' || tag === 'area') {
        const href = el.getAttribute('href') ?? el.getAttribute('xlink:href')
        if (href !== null && !el.getAttribute('title')) el.setAttribute('title', href)
      }
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase()
        const local = (attr.localName || attr.name).toLowerCase()
        if (name.startsWith('on') || local.startsWith('on')) {
          el.removeAttribute(attr.name)
          continue
        }
        if (name === 'style') {
          el.setAttribute(attr.name, sanitizeCssText(attr.value))
          continue
        }
        if (
          name === 'href' ||
          name === 'xlink:href' ||
          local === 'href' ||
          name === 'action' ||
          name === 'formaction'
        ) {
          el.removeAttribute(attr.name)
        }
      }
      if (tag === 'style' && el.textContent) {
        el.textContent = sanitizeCssText(el.textContent)
      }
    }
    const csp = doc.createElement('meta')
    csp.setAttribute('http-equiv', 'Content-Security-Policy')
    csp.setAttribute('content', HTML_PREVIEW_CSP)
    doc.head.prepend(csp)
    const charset = doc.createElement('meta')
    charset.setAttribute('charset', 'utf-8')
    doc.head.prepend(charset)
    return `<!doctype html>\n${doc.documentElement.outerHTML}`
  }

  const stripped = stripUntilStable(withoutCdata, (s) =>
    s
      .replace(CDATA_SECTION, '')
      .replace(
        /<(script|noscript|iframe|frame|frameset|object|embed|applet|base|link|meta|animate|animateMotion|animateTransform|set|foreignObject)\b[^>]*>[\s\S]*?<\/\1\s*>|<\/?(script|noscript|iframe|frame|frameset|object|embed|applet|base|link|meta|animate|animateMotion|animateTransform|set|foreignObject)\b[^>]*\/?>/gi,
        ''
      )
      .replace(DANGEROUS_ATTR, '')
      .replace(/\s+(?:(?:xlink:)?href|action|formaction)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  )
  return `<!doctype html>\n<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}"></head><body>${sanitizeCssText(stripped)}</body></html>`
}
