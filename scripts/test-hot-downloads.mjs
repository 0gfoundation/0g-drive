// Reads since Storage v0.4.0 (D56), against the testnet relayer and its hot
// nodes, with a fresh storage key in the test account (scripts/v2-account.mjs).
// Every read is a ticket signed by the drive's key and a hot node's answer:
// none from the relayer's old free path, many at once with none refused, a
// file's first bytes read twice on one ticket; a big upload is warmed; a key
// the account doesn't know is refused, never read some other way; a node
// serving wrong bytes and a failing node are each left for another, and the
// file still arrives whole. Every file is deleted at the end.
// Usage: npm run test:hot-downloads
import { ethers } from 'ethers'
import { randomBytes } from 'node:crypto'
import { V2Backend, RelayerClient, V2_TESTNET, HOT_MIN_BYTES } from '../core/dist/index.js'
import { registerTestKey } from './lib/account.mjs'

const t0 = Date.now()
const stamp = () => `[${((Date.now() - t0) / 1000).toFixed(0)}s]`
let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) passed++
  else failed++
  console.log(`${stamp()} ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const same = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0

// every request, as the core makes it: the relayer's free reads, ticket requests, hot node reads
const R = new URL(V2_TESTNET.relayer).host
const log = []
let inFlightFree = 0
let maxInFlightFree = 0
/** a test's hook into hot node responses: return a Response to send instead */
let hotHook = null
const realFetch = globalThis.fetch
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url)
  const headers = new Headers(init.headers)
  const kind = url.host === R ? (url.pathname.startsWith('/v1/files/') ? 'free' : url.pathname.startsWith('/v1/hot/') ? 'ticket' : 'relayer') : url.pathname.startsWith('/v1/files/') ? 'hot' : 'other'
  const entry = { kind, host: url.host, path: url.pathname, range: headers.get('range'), body: typeof init.body === 'string' ? init.body : null, status: 0 }
  log.push(entry)
  if (kind === 'free') maxInFlightFree = Math.max(maxInFlightFree, ++inFlightFree)
  try {
    const res = await realFetch(input, init)
    entry.status = res.status
    if (kind === 'hot' && hotHook) {
      const swapped = await hotHook(res, entry)
      if (swapped) return swapped
    }
    if (kind !== 'free') return res
    // count a free read in flight until its body is read
    const reader = res.body?.getReader()
    if (!reader) return (inFlightFree--, res)
    const body = new ReadableStream({
      async pull(c) {
        const { done, value } = await reader.read().catch((e) => (inFlightFree--, Promise.reject(e)))
        if (done) {
          inFlightFree--
          c.close()
        } else c.enqueue(value)
      },
    })
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers })
  } catch (e) {
    if (kind === 'free') inFlightFree--
    throw e
  }
}
const since = (i) => log.slice(i)

const account = ethers.Wallet.createRandom()
const { revoke } = await registerTestKey(account)
console.log(`Storage key: ${account.address}`)

const masterKey = crypto.getRandomValues(new Uint8Array(32))
const backend = (acct = account, opts = {}) => new V2Backend(new RelayerClient(V2_TESTNET), acct, masterKey, opts)
const main = backend()

// files as the app stores them: each encrypted with a key of its own
const files = [
  { name: 'big', bytes: randomBytes(HOT_MIN_BYTES + 3 * 1024 * 1024) },
  ...Array.from({ length: 8 }, (_, i) => ({ name: `small${i}`, bytes: randomBytes(64 * 1024 + i) })),
]
for (const f of files) f.key = crypto.getRandomValues(new Uint8Array(32))
const uploadStart = log.length
const up = await main.uploadFiles(
  files.map((f) => ({ data: f.bytes, encryption: { type: 'aes256', key: f.key } })),
  {}
)
check('files uploaded', up.files.every((r) => r.ok), up.files.filter((r) => !r.ok).map((r) => r.error).join('; '))
files.forEach((f, i) => (f.meta = { id: f.name, name: f.name, size: f.bytes.length, encryption: 'aes256', rootHashes: up.files[i].ref.rootHashes, txHashes: [] }))
const big = files[0]
const bigHash = big.meta.rootHashes[0].slice(2)
const read = (f, b = main) => b.download(f.meta, { decryption: { symmetricKey: f.key } })

// --- warming: a big upload is read one byte from a hot node, small ones aren't
let warmed = null
for (let i = 0; i < 60 && !warmed; i++) {
  warmed = since(uploadStart).find((e) => e.kind === 'hot' && e.range === 'bytes=0-0' && e.path.includes(bigHash) && e.status === 206)
  if (!warmed) await sleep(1000)
}
check('a big upload is warmed on a hot node (one byte read)', !!warmed, warmed ? warmed.host : 'no warming read seen')
const tickets = since(uploadStart).filter((e) => e.kind === 'ticket')
check('only the big upload asks for a ticket', tickets.length >= 1 && tickets.every((e) => e.path.includes(bigHash)), `${tickets.length} ticket requests`)
await sleep(20_000) // the node fills the whole file in the background

// --- every read: a ticket and a hot node, many at once
{
  const i = log.length
  maxInFlightFree = 0
  const relayer = main.relayer
  const results = await Promise.all([
    ...files.slice(1).map((f) => relayer.head(f.meta.rootHashes[0].slice(2), 20, { signer: account })),
    ...files.slice(1, 5).map((f) => read(f)),
  ])
  const refused = since(i).filter((e) => e.status === 429).length
  check('12 reads at once: none refused 429', refused === 0, `${refused} refused`)
  check('they all read right', results.slice(8).every((r, k) => same(r.data, files[1 + k].bytes)) && results.slice(0, 8).every((h) => h.length === 20))
  check('none from the relayer’s old free path: each a ticket, then a hot node', since(i).every((e) => e.kind !== 'free') && since(i).filter((e) => e.kind === 'ticket').length >= 12)
  const j = log.length
  await relayer.head(files[1].meta.rootHashes[0].slice(2), 40, { signer: account })
  check('a file’s first bytes read again on the same ticket', since(j).every((e) => e.kind !== 'ticket') && since(j).some((e) => e.kind === 'hot'))
}

// --- a big file from a hot node
{
  const i = log.length
  const a = performance.now()
  const r = await read(big)
  const secs = (performance.now() - a) / 1000
  const hot = since(i).filter((e) => e.kind === 'hot')
  check('a big file is read from a hot node', hot.length >= 1 && hot.every((e) => e.status === 200 || e.status === 206), hot.map((e) => `${e.host} ${e.status}`).join(', '))
  check('… and decrypts to the bytes stored', same(r.data, big.bytes))
  const mb = big.bytes.length / 1024 / 1024
  console.log(`${stamp()} ${mb.toFixed(0)} MB in ${secs.toFixed(1)} s (${(mb / secs).toFixed(1)} MB/s)`)
}

// --- a key the account doesn't know: refused, and nothing read some other way
{
  const stranger = backend(ethers.Wallet.createRandom())
  const i = log.length
  const err = await read(files[1], stranger).then(() => null, (e) => e)
  const asked = since(i).filter((e) => e.kind === 'ticket')
  check('a key the account doesn’t know is refused a ticket, and reads nothing', err !== null && asked.length >= 1 && asked.every((e) => e.status === 401 || e.status === 403) && since(i).every((e) => e.kind !== 'free' && e.kind !== 'hot'),
    `${err?.message} · ${asked.map((e) => e.status).join(',')}`)
}

// --- a hot node serving wrong bytes: caught, and another node gives the file
{
  let once = false
  hotHook = async (res) => {
    if (once) return null
    once = true
    const bytes = new Uint8Array(await res.arrayBuffer())
    bytes[bytes.length >> 1] ^= 0xff
    return new Response(bytes, { status: res.status, headers: res.headers })
  }
  const i = log.length
  const r = await read(big, backend()).then((x) => x, (e) => e)
  hotHook = null
  const asked = since(i).filter((e) => e.kind === 'ticket')
  check('wrong bytes from a hot node are caught; another node gives the file', same(r.data ?? new Uint8Array(), big.bytes) && asked.length >= 2, r.message ?? `${asked.length} tickets`)
}

// --- a hot node failing: the next ticket avoids it
{
  let failedOnce = false
  hotHook = async (res, entry) => {
    if (failedOnce) return null
    failedOnce = true
    await res.body?.cancel()
    entry.status = 503
    return new Response(JSON.stringify({ code: 'Unavailable', reason: 'AT_CAPACITY', retry: true }), { status: 503 })
  }
  const i = log.length
  const r = await read(big, backend())
  hotHook = null
  const asked = since(i).filter((e) => e.kind === 'ticket')
  const avoid = asked[1]?.body ? JSON.parse(asked[1].body).avoid : undefined
  check('a failing hot node is avoided on the next ticket', asked.length >= 2 && Array.isArray(avoid) && avoid.length === 1, `tickets ${asked.length}, avoid ${JSON.stringify(avoid)}`)
  check('… and the file still arrives whole', same(r.data, big.bytes))
}

// (what hot reads cost shows in the account's balance at the account service, which a storage key can't read)
for (const f of files) await main.relayer.delete(account, f.meta.rootHashes[0].slice(2)).catch((e) => console.log(`could not delete ${f.name}: ${e.message}`))
console.log(`${stamp()} files deleted`)
await revoke()

console.log(failed ? `${failed} FAILED` : `${passed}/${passed} checks passed`)
process.exit(failed ? 1 : 0)
