// /_account/v1/…: relay to the 0G account service, which answers no CORS,
// so a page can't call it itself (core/src/accountservice.ts). The drive
// signs in by an emailed code, registers its storage key and, on a new
// device, a session key to find the drive (docs/decisions.md D48); and adds
// funds to the account by card: a top-up opens 0G Pay's Stripe checkout
// for it, read back to see it paid (D50); and shows the account's balance
// to its owner, signed in (D53), or to the drive's read-only key, which
// signs each read (D54).
//
// On Vercel this is a function (web/vercel.json rewrites /_account/… to
// /api/account?path=…); the dev server runs the same handler (vite.config.ts).
// Stores and logs nothing: the session token passes through in the
// Authorization header, as the page sent it, and a signed read's
// X-0G-Timestamp and X-0G-Signature to the balance alone. Only the routes
// the drive uses, and only storage keys and the one management key that
// reads the account (account:read, nothing else): no members; of money,
// the balance, a card top-up and its status alone.

const SERVICE = 'https://galileo-account-server.0g.ai'
const MAX_BODY = 16 * 1024
const TIMEOUT_MS = 30_000
const MAX_SESSION_TTL_SECS = 86_400
const MAX_TOPUP_MICROS = 10_000_000_000

const ROUTES: [string, RegExp][] = [
  ['POST', /^\/v1\/auth\/email\/(start|verify)$/],
  ['GET', /^\/v1\/accounts$/],
  ['GET', /^\/v1\/accounts\/[\w-]+\/keys$/],
  ['POST', /^\/v1\/keys\/nonce$/],
  ['POST', /^\/v1\/accounts\/[\w-]+\/(keys|session-keys)$/],
  ['DELETE', /^\/v1\/keys\/[\w-]+$/],
  ['POST', /^\/v1\/accounts\/[\w-]+\/topups$/],
  ['GET', /^\/v1\/accounts\/[\w-]+\/topups\/cs_(test|live)_\w+$/],
  ['GET', /^\/v1\/accounts\/[\w-]+\/balance$/],
]

const deny = (status: number) => new Response(null, { status })

const nonEmptyStr = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max

const isJsonContentType = (header: string | null): boolean => {
  if (!header) return false
  const media = header.split(';')[0]?.trim().toLowerCase()
  return media === 'application/json'
}

export function isSameOriginAccountRequest(request: Request): boolean {
  const fetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase()
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false
  const origin = request.headers.get('origin')
  if (!origin) return true
  let parsedOrigin: URL
  try {
    parsedOrigin = new URL(origin)
  } catch {
    return false
  }
  const reqUrl = new URL(request.url)
  const fwdHost = request.headers.get('x-forwarded-host') ?? request.headers.get('host')
  const fwdProto = request.headers.get('x-forwarded-proto')
  const expectedOrigin = fwdHost
    ? `${(fwdProto ?? reqUrl.protocol.replace(/:$/, '')).toLowerCase()}://${fwdHost.toLowerCase()}`
    : reqUrl.origin.toLowerCase()
  return parsedOrigin.origin.toLowerCase() === expectedOrigin
}

/** Parse and re-serialize only validated allowlisted fields per POST route. Returns null if rejected. */
export function validateAccountPostBody(path: string, rawBody: string): string | null {
  if (path === '/v1/keys/nonce') {
    return rawBody.trim() === '' ? '' : null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const b = parsed as Record<string, unknown>

  if (path === '/v1/auth/email/start') {
    if (!nonEmptyStr(b.address, 320)) return null
    return JSON.stringify({ address: b.address })
  }
  if (path === '/v1/auth/email/verify') {
    if (!nonEmptyStr(b.address, 320) || !nonEmptyStr(b.code, 64)) return null
    return JSON.stringify({ address: b.address, code: b.code })
  }
  if (path.endsWith('/session-keys')) {
    if (
      b.product !== 'storage' ||
      !Number.isSafeInteger(b.ttl_secs) ||
      (b.ttl_secs as number) <= 0 ||
      (b.ttl_secs as number) > MAX_SESSION_TTL_SECS ||
      !nonEmptyStr(b.address, 128) ||
      !nonEmptyStr(b.nonce, 256) ||
      !nonEmptyStr(b.signature, 512)
    ) {
      return null
    }
    return JSON.stringify({
      product: 'storage',
      ttl_secs: b.ttl_secs,
      address: b.address,
      nonce: b.nonce,
      signature: b.signature,
    })
  }
  if (path.endsWith('/keys')) {
    if (
      b.type !== 'signed' ||
      b.expires_at !== 0 ||
      !nonEmptyStr(b.principal_id, 128) ||
      !nonEmptyStr(b.name, 128) ||
      !nonEmptyStr(b.address, 128) ||
      !nonEmptyStr(b.nonce, 256) ||
      !nonEmptyStr(b.signature, 512)
    ) {
      return null
    }
    if (b.purpose === 'mgmt') {
      if (
        !Array.isArray(b.scopes) ||
        b.scopes.length !== 1 ||
        b.scopes[0] !== 'account:read' ||
        b.products !== undefined
      ) {
        return null
      }
      return JSON.stringify({
        type: 'signed',
        purpose: 'mgmt',
        principal_id: b.principal_id,
        name: b.name,
        scopes: ['account:read'],
        expires_at: 0,
        address: b.address,
        nonce: b.nonce,
        signature: b.signature,
      })
    }
    if ((b.purpose ?? 'product') === 'product') {
      if (
        !Array.isArray(b.products) ||
        b.products.length !== 1 ||
        b.products[0] !== 'storage' ||
        b.scopes !== undefined
      ) {
        return null
      }
      return JSON.stringify({
        type: 'signed',
        purpose: 'product',
        principal_id: b.principal_id,
        name: b.name,
        products: ['storage'],
        expires_at: 0,
        address: b.address,
        nonce: b.nonce,
        signature: b.signature,
      })
    }
    return null
  }
  if (path.endsWith('/topups')) {
    if (
      !Number.isSafeInteger(b.amount_micros) ||
      (b.amount_micros as number) <= 0 ||
      (b.amount_micros as number) > MAX_TOPUP_MICROS
    ) {
      return null
    }
    return JSON.stringify({ amount_micros: b.amount_micros })
  }
  return null
}

async function relay(request: Request): Promise<Response> {
  const path = '/' + (new URL(request.url).searchParams.get('path') ?? '')
  if (path.includes('..') || /%(?:2e|2f|5c)/i.test(path) || !ROUTES.some(([m, re]) => m === request.method && re.test(path))) {
    return deny(404)
  }
  if (!isSameOriginAccountRequest(request)) return deny(403)
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY) return deny(413)

  let serializedBody: string | undefined
  if (request.method === 'POST') {
    const rawBody = await request.text()
    if (rawBody.length > MAX_BODY) return deny(413)
    if (path !== '/v1/keys/nonce' && !isJsonContentType(request.headers.get('content-type'))) {
      return deny(415)
    }
    const validated = validateAccountPostBody(path, rawBody)
    if (validated === null) return deny(403)
    serializedBody = validated || undefined
  }

  const headers: Record<string, string> = {}
  const auth = request.headers.get('authorization')
  if (auth) headers.authorization = auth
  const idem = request.headers.get('idempotency-key')
  if (idem && /^[\w-]{1,255}$/.test(idem)) headers['idempotency-key'] = idem
  const ts = request.headers.get('x-0g-timestamp')
  const sig = request.headers.get('x-0g-signature')
  if (ts && sig && path.endsWith('/balance') && /^\d{1,12}$/.test(ts) && /^(0x)?[0-9a-fA-F]{130}$/.test(sig)) {
    headers['x-0g-timestamp'] = ts
    headers['x-0g-signature'] = sig
  }
  if (serializedBody) headers['content-type'] = 'application/json'
  let up: Response
  try {
    up = await fetch(SERVICE + path, {
      method: request.method,
      headers,
      body: serializedBody,
      redirect: 'error',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)]),
    })
  } catch {
    return deny(502)
  }
  return new Response(await up.text(), {
    status: up.status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-0gdrive-relay': '1',
    },
  })
}

export const GET = relay
export const POST = relay
export const DELETE = relay
