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

/** A key registration through here makes a storage key, or a signed key that reads the account, and nothing else. */
function storageKeyOnly(path: string, body: string): boolean {
  if (!/\/(keys|session-keys)$/.test(path) || path === '/v1/keys/nonce') return true
  try {
    const b = JSON.parse(body) as { type?: unknown; purpose?: unknown; products?: unknown; product?: unknown; scopes?: unknown }
    if (path.endsWith('/session-keys')) return b.product === 'storage'
    if (b.type === 'signed' && b.purpose === 'mgmt') return JSON.stringify(b.scopes) === '["account:read"]' && b.products === undefined
    return b.type === 'signed' && (b.purpose ?? 'product') === 'product' && JSON.stringify(b.products) === '["storage"]' && b.scopes === undefined
  } catch {
    return false
  }
}

/** A top-up names an amount and nothing else. */
function amountOnly(path: string, body: string): boolean {
  if (!path.endsWith('/topups')) return true
  try {
    const b = JSON.parse(body) as Record<string, unknown>
    return Object.keys(b).join() === 'amount_micros' && Number.isSafeInteger(b.amount_micros) && (b.amount_micros as number) > 0
  } catch {
    return false
  }
}

async function relay(request: Request): Promise<Response> {
  const path = '/' + (new URL(request.url).searchParams.get('path') ?? '')
  if (path.includes('..') || !ROUTES.some(([m, re]) => m === request.method && re.test(path))) return deny(404)
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY) return deny(413)
  const body = request.method === 'POST' ? await request.text() : undefined
  if (body && body.length > MAX_BODY) return deny(413)
  if (request.method === 'POST' && !(storageKeyOnly(path, body ?? '') && amountOnly(path, body ?? ''))) return deny(403)

  const headers: Record<string, string> = {}
  const auth = request.headers.get('authorization')
  if (auth) headers.authorization = auth
  // a top-up's retry answers the same checkout
  const idem = request.headers.get('idempotency-key')
  if (idem && /^[\w-]{1,255}$/.test(idem)) headers['idempotency-key'] = idem
  // the read-only key's signed read of the balance
  const ts = request.headers.get('x-0g-timestamp')
  const sig = request.headers.get('x-0g-signature')
  if (ts && sig && path.endsWith('/balance') && /^\d{1,12}$/.test(ts) && /^(0x)?[0-9a-fA-F]{130}$/.test(sig)) {
    headers['x-0g-timestamp'] = ts
    headers['x-0g-signature'] = sig
  }
  if (body) headers['content-type'] = 'application/json'
  let up: Response
  try {
    up = await fetch(SERVICE + path, {
      method: request.method,
      headers,
      body: body || undefined,
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)]),
    })
  } catch {
    return deny(502)
  }
  return new Response(await up.text(), {
    status: up.status,
    headers: { 'content-type': up.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store', 'x-0gdrive-relay': '1' },
  })
}

export const GET = relay
export const POST = relay
export const DELETE = relay
