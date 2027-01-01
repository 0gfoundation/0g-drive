// /_models/<host>/<path>: fallback route for on-device AI model files
// (see src/ai/netfetch.ts). GET only, pinned to exact allowed model and
// ONNX Runtime paths, follows redirects only to allowlisted CDN hosts,
// and forces binary download headers.

const ALLOWED: Record<string, RegExp> = {
  'huggingface.co':
    /^\/Xenova\/(?:paraphrase-multilingual-MiniLM-L12-v2|clip-vit-base-patch32)\/resolve\/(?:main|[0-9a-f]{40})\/(?:config\.json|tokenizer\.json|tokenizer_config\.json|special_tokens_map\.json|preprocessor_config\.json|vocab\.json|merges\.txt|sentencepiece\.bpe\.model|added_tokens\.json|onnx\/(?:model|vision_model|text_model)(?:_quantized)?\.onnx)$/,
  'cdn.jsdelivr.net':
    /^\/npm\/onnxruntime-web@1\.31\.0-dev\.20260914-8d85527a0\/dist\/ort-wasm-simd-threaded(?:\.(?:asyncify|jsep|jspi))?\.(?:wasm|mjs)$/,
}

const REDIRECT_HOSTS = new Set([
  'huggingface.co',
  'cdn-lfs.huggingface.co',
  'cdn-lfs.hf.co',
  'cdn-lfs-us-1.hf.co',
  'cdn-lfs-eu-1.hf.co',
  'cas-bridge.xethub.hf.co',
  'cas-server.xethub.hf.co',
  'cdn.jsdelivr.net',
  'fastly.jsdelivr.net',
  'gcore.jsdelivr.net',
])

const MAX_REDIRECTS = 3
const PASS_HEADERS = ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']

export function validateModelTarget(rest: string): { host: string; path: string } | null {
  if (!rest || /[?#\\]/.test(rest) || /[\u0000-\u001f\u007f]/.test(rest)) return null
  if (rest.includes('..') || /%(?:2e|2f|5c)/i.test(rest)) return null
  const slash = rest.indexOf('/')
  if (slash <= 0) return null
  const host = rest.slice(0, slash)
  const path = rest.slice(slash)
  const rule = ALLOWED[host]
  if (!rule || !rule.test(path)) return null
  return { host, path }
}

export function resolveModelRedirect(locationHeader: string, currentUrl: string): string | null {
  let next: URL
  try {
    next = new URL(locationHeader, currentUrl)
  } catch {
    return null
  }
  if (next.protocol !== 'https:' || next.username || next.password) return null
  if (!REDIRECT_HOSTS.has(next.hostname.toLowerCase())) return null
  return next.href
}

export async function GET(request: Request): Promise<Response> {
  const rest = new URL(request.url).searchParams.get('path') ?? ''
  const target = validateModelTarget(rest)
  if (!target) return new Response(null, { status: 404 })

  const headers: Record<string, string> = { 'accept-encoding': 'identity' }
  const range = request.headers.get('range')
  if (range) headers.range = range

  let currentUrl = `https://${target.host}${target.path}`
  let up: Response | null = null
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetch(currentUrl, { headers, redirect: 'manual', signal: request.signal })
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined)
        const loc = res.headers.get('location')
        if (!loc || hop === MAX_REDIRECTS) return new Response(null, { status: 502 })
        const nextUrl = resolveModelRedirect(loc, currentUrl)
        if (!nextUrl) return new Response(null, { status: 502 })
        currentUrl = nextUrl
        continue
      }
      up = res
      break
    }
  } catch {
    return new Response(null, { status: 502 })
  }
  if (!up) return new Response(null, { status: 502 })

  const out = new Headers({
    'x-0gdrive-proxy': '1',
    'content-type': 'application/octet-stream',
    'content-disposition': 'attachment',
    'x-content-type-options': 'nosniff',
  })
  for (const h of PASS_HEADERS) {
    const v = up.headers.get(h)
    if (v) out.set(h, v)
  }
  return new Response(up.body, { status: up.status, headers: out })
}
