import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isAllowedExternalUrl, resolvePublicUrl } from '../../assistant/src/knowledge.ts'
import { isSameOriginAccountRequest, validateAccountPostBody } from '../../web/api/account.ts'
import { resolveModelRedirect, validateModelTarget } from '../../web/api/models.ts'
import { isAllowedNodeRpc, isPublicIp } from '../../web/api/node.ts'
import { cleanText } from '../../web/src/ai/subject.ts'
import {
  HTML_PREVIEW_CSP,
  inertHtml,
  inertSvgDocument,
  isSvgMime,
  normalizeMime,
  previewKind,
  SVG_PREVIEW_CSP,
  sanitizeSvgMarkup,
} from '../../web/src/previewSanitize.ts'
import { validateWalletRedirectUrl } from '../../web/src/walletConnect.ts'

describe('Security invariants', () => {
  it('strips active scripts, foreignObject, handlers, external URLs, and nested obfuscations in SVG previews', () => {
    const hostileSvgs = [
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><circle r="10"/></svg>',
      '<svg><scr<script></script>ipt>alert(1)</script><rect width="10" height="10"/></svg>',
      '<svg><foreignObject width="100" height="100"><body onload="alert(1)"><iframe src="https://evil.test"></iframe></body></foreignObject></svg>',
      '<svg><a xlink:href="javascript:alert(1)" href="data:text/html,<script>1</script>"><text>hi</text></a></svg>',
      '<svg><use href="https://evil.test/sprite.svg#x"/><image href="data:image/svg+xml;base64,PHN2Zz4="/></svg>',
      '<svg><style>@import url("https://evil.test/x.css"); rect { fill: url("https://evil.test/p.png"); stroke: url(#grad1); }</style><rect/></svg>',
      '<svg><circle onclick=alert(1) onpointerover=\'alert(2)\' r="5"/><script>unclosed',
    ]
    for (const raw of hostileSvgs) {
      const cleaned = sanitizeSvgMarkup(raw)
      const doc = inertSvgDocument(raw)
      assert.doesNotMatch(cleaned, /<script\b/i)
      assert.doesNotMatch(cleaned, /<foreignObject\b/i)
      assert.doesNotMatch(cleaned, /<iframe\b/i)
      assert.doesNotMatch(cleaned, /\bon[a-z]+\s*=/i)
      assert.doesNotMatch(cleaned, /javascript:/i)
      assert.doesNotMatch(cleaned, /data:text\/html/i)
      assert.doesNotMatch(cleaned, /data:image\/svg\+xml/i)
      assert.doesNotMatch(cleaned, /https:\/\/evil\.test/i)
      assert.doesNotMatch(cleaned, /@import/i)
      assert.ok(doc.includes(SVG_PREVIEW_CSP))
    }
    const benign =
      '<svg viewBox="0 0 24 24"><defs><linearGradient id="g1"/></defs><rect fill="url(#g1)"/><image href="data:image/png;base64,AAAA"/></svg>'
    const kept = sanitizeSvgMarkup(benign)
    assert.ok(kept.includes('url(#g1)'))
    assert.ok(kept.includes('data:image/png;base64,AAAA'))
  })

  it('strips active scripts, event handlers, meta refresh, and hrefs in inertHtml', () => {
    const hostile =
      '<html><head><base href="https://evil.test/"><meta http-equiv="refresh" content="0;url=https://evil.test"><script>alert(1)</script></head><body onload="alert(2)"><scr<script></script>ipt>alert(3)</script><a href="javascript:alert(4)">link</a><iframe src="https://evil.test"></iframe></body></html>'
    const out = inertHtml(hostile)
    assert.ok(out.includes(HTML_PREVIEW_CSP))
    assert.doesNotMatch(out, /<script\b/i)
    assert.doesNotMatch(out, /<iframe\b/i)
    assert.doesNotMatch(out, /<base\b/i)
    assert.doesNotMatch(out, /http-equiv\s*=\s*["']?refresh/i)
    assert.doesNotMatch(out, /\bonload\s*=/i)
    assert.doesNotMatch(out, /\bhref\s*=\s*["']javascript:/i)
  })

  it('classifies parameterised and uppercase SVG MIME types as sandboxed svg, never image', () => {
    const base = { id: 'f1', name: 'payload.bin', size: 128, rootHashes: ['0x1'], uploadedAt: 1 }
    for (const mime of ['image/svg+xml', 'image/svg+xml; charset=utf-8', 'IMAGE/SVG+XML', ' Image/SVG+XML ; version=1.1 ']) {
      assert.equal(isSvgMime(mime), true)
      assert.equal(previewKind({ ...base, mime }), 'svg')
    }
    assert.equal(normalizeMime('IMAGE/PNG; charset=binary'), 'image/png')
    assert.equal(isSvgMime('image/png'), false)
    assert.equal(previewKind({ ...base, name: 'photo.png', mime: 'IMAGE/PNG; charset=binary' }), 'image')
  })

  it('fails closed on SVG XML parsererror, strips CDATA/<link>/<animate>/<set>/href, and allowlists raster image MIMEs', () => {
    const prevDOMParser = globalThis.DOMParser
    try {
      globalThis.DOMParser = class {
        parseFromString() {
          return {
            documentElement: { localName: 'parsererror', tagName: 'parsererror' },
            getElementsByTagName: (tag) => (tag === 'parsererror' ? [{}] : []),
            getElementsByTagNameNS: () => [{}],
          }
        }
      }
      assert.equal(sanitizeSvgMarkup('<svg><broken'), '')
    } finally {
      if (prevDOMParser === undefined) delete globalThis.DOMParser
      else globalThis.DOMParser = prevDOMParser
    }

    const svgInput =
      '<svg><![CDATA[<script>alert(1)</script>]]><link rel="stylesheet" href="https://evil.test/x.css"/><animate attributeName="href" to="javascript:alert(1)"/><set attributeName="onbegin" to="alert(1)"/><a href="https://evil.test"><text>x</text></a><circle r="4"/></svg>'
    const cleanedSvg = sanitizeSvgMarkup(svgInput)
    assert.doesNotMatch(cleanedSvg, /CDATA|<link\b|<animate\b|<set\b|evil\.test|href=/i)

    const htmlInput =
      '<html><head><link rel="prefetch" href="https://evil.test/ping"><meta name="x" content="y"></head><body><svg><a xlink:href="https://evil.test"><text>go</text></a></svg></body></html>'
    const cleanedHtml = inertHtml(htmlInput)
    assert.doesNotMatch(cleanedHtml, /<link\b|xlink:href|evil\.test/i)

    const base = { id: 'f1', name: 'mystery.bin', size: 128, rootHashes: ['0x1'], uploadedAt: 1 }
    assert.equal(previewKind({ ...base, mime: 'image/png' }), 'image')
    assert.equal(previewKind({ ...base, mime: 'image/x-exotic-scriptable' }), 'none')
  })

  it('allows only https universal links or explicit safe wallet schemes for WalletConnect redirects', () => {
    assert.equal(validateWalletRedirectUrl('https://metamask.app.link/wc'), 'https://metamask.app.link/wc')
    assert.equal(validateWalletRedirectUrl('metamask://wc'), 'metamask://wc')
    assert.equal(validateWalletRedirectUrl('trust://'), 'trust://')
    for (const bad of [
      '',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'http://metamask.app.link',
      'https://user:pass@example.com',
      'evilscheme://steal',
    ]) {
      assert.equal(validateWalletRedirectUrl(bad), null, `should reject ${bad}`)
    }
  })

  it('runs subject.ts cleanText in linear time on adversarial footnote-mark inputs while stripping author lists', () => {
    const start = performance.now()
    const out1 = cleanText(`John Smith ${'1'.repeat(20_000)}!`)
    const out2 = cleanText(`John Smith ${'1 '.repeat(5_000)}!`)
    const elapsedMs = performance.now() - start
    assert.ok(elapsedMs < 200, `cleanText took ${elapsedMs.toFixed(1)} ms`)
    assert.ok(out1.includes('John Smith'))
    assert.ok(out2.includes('John Smith'))

    const paper = cleanText('Ming Zeng¹, Xiang Li* and Wei Chen. Transformer routing study.')
    assert.doesNotMatch(paper, /Ming Zeng|Xiang Li|Wei Chen/)
    assert.match(paper, /Transformer routing study/)
  })

  it('enforces assistant publicUrl allowlist and external link host allowlist', () => {
    const docs = new Map([['0gdrive:README.md', { u: 'https://github.com/0gfoundation/0g-drive/blob/abc/README.md' }]])
    const repos = new Map([
      ['0gfoundation/0g-storage-node', { repo: '0gfoundation/0g-storage-node', commit: 'deadbeef', files: ['src/main.rs'] }],
    ])
    assert.equal(
      resolvePublicUrl('github:0gfoundation/0g-storage-node/src/main.rs', docs, repos),
      'https://github.com/0gfoundation/0g-storage-node/blob/deadbeef/src/main.rs'
    )
    assert.equal(resolvePublicUrl('github:0gfoundation/0g-storage-node/../../evil/repo/p.js', docs, repos), null)
    assert.equal(resolvePublicUrl('github:0gfoundation/0g-storage-node/unlisted.rs', docs, repos), null)
    assert.equal(resolvePublicUrl('docs:../escape', docs, repos), null)
    assert.equal(resolvePublicUrl('docs:concepts/storage.md', docs, repos), 'https://docs.0g.ai/concepts/storage')

    assert.equal(isAllowedExternalUrl('https://docs.0g.ai/storage'), true)
    assert.equal(isAllowedExternalUrl('https://0g.ai'), true)
    assert.equal(isAllowedExternalUrl('https://github.com/0gfoundation/0g-drive'), true)
    assert.equal(isAllowedExternalUrl('https://evil.test/phish'), false)
    assert.equal(isAllowedExternalUrl('https://0g.ai.evil.test/phish'), false)
    assert.equal(isAllowedExternalUrl('https://github.com/attacker/repo'), false)
    assert.equal(isAllowedExternalUrl('https://github.com/0gfoundation/../attacker/repo'), false)
  })

  it('hardens model, storage-node, and account relay validators', () => {
    assert.ok(validateModelTarget('huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/tokenizer.json'))
    assert.equal(validateModelTarget('huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/index.html'), null)
    assert.equal(validateModelTarget('huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/%2e%2e/secret'), null)
    assert.equal(validateModelTarget('huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/tokenizer.json?x=1'), null)
    assert.equal(resolveModelRedirect('https://evil.test/payload.html', 'https://huggingface.co/x'), null)
    assert.equal(
      resolveModelRedirect('https://cdn-lfs.hf.co/blob/123', 'https://huggingface.co/x'),
      'https://cdn-lfs.hf.co/blob/123'
    )

    assert.equal(isPublicIp('34.83.53.209'), true)
    assert.equal(isPublicIp('::127.0.0.1'), false)
    for (const priv of ['127.0.0.1', '10.0.0.1', '172.16.0.5', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fe80::1', 'fc00::1', '::ffff:169.254.169.254']) {
      assert.equal(isPublicIp(priv), false, `should block private IP ${priv}`)
    }
    assert.equal(isAllowedNodeRpc({ method: 'zgs_getFileInfo' }), true)
    assert.equal(isAllowedNodeRpc({ method: 'zgs_adminReset' }), false)
    assert.equal(isAllowedNodeRpc({ method: 'eth_blockNumber' }), false)

    assert.equal(
      validateAccountPostBody('/v1/accounts/acc1/session-keys', JSON.stringify({
        product: 'storage',
        ttl_secs: 3600,
        address: '0xabc',
        nonce: 'n1',
        signature: '0xsig',
        extra_injected: true,
      })),
      JSON.stringify({ product: 'storage', ttl_secs: 3600, address: '0xabc', nonce: 'n1', signature: '0xsig' })
    )
    assert.equal(
      validateAccountPostBody('/v1/accounts/acc1/session-keys', JSON.stringify({
        product: 'storage',
        ttl_secs: 99999999,
        address: '0xabc',
        nonce: 'n1',
        signature: '0xsig',
      })),
      null
    )
    assert.equal(validateAccountPostBody('/v1/keys/nonce', ''), '')
    assert.equal(
      isSameOriginAccountRequest(new Request('https://drive.0g.ai/api/account', {
        headers: { origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' },
      })),
      false
    )
    assert.equal(
      isSameOriginAccountRequest(new Request('https://drive.0g.ai/api/account', {
        headers: { origin: 'https://drive.0g.ai', 'sec-fetch-site': 'same-origin' },
      })),
      true
    )
  })
})
