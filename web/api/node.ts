// /_node/<ip>:<port>: HTTPS relay to trusted 0G storage nodes. POST only,
// exact allowlisted zgs_* methods only, trusted indexer nodes only, public
// IPs only, no redirects.

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

// Same indexers as core/src/config.ts
const INDEXERS = [
  'https://indexer-storage-testnet-turbo.0g.ai',
  'https://indexer-storage-testnet-standard.0g.ai',
  'https://indexer-storage-turbo.0g.ai',
  'https://indexer-storage.0g.ai',
]
const NODES_TTL_MS = 60_000
const MISS_REFRESH_MS = 10_000 // an unknown target re-reads the lists at most this often
const MAX_BODY = 4 * 1024 * 1024 // a batch of segments; Vercel's request limit is 4.5 MB
const TIMEOUT_MS = 60_000

export const ALLOWED_ZGS_METHODS = new Set([
  'zgs_downloadSegment',
  'zgs_downloadSegmentByTxSeq',
  'zgs_downloadSegmentWithProof',
  'zgs_downloadSegmentWithProofByTxSeq',
  'zgs_getFileInfo',
  'zgs_getFileInfoByTxSeq',
  'zgs_getSectorProof',
  'zgs_getShardConfig',
  'zgs_getStatus',
  'zgs_uploadSegment',
  'zgs_uploadSegmentByTxSeq',
  'zgs_uploadSegments',
  'zgs_uploadSegmentsByTxSeq',
])

function isPublicIpv4(ip: string): boolean {
  const parts = ip.split('.')
  if (parts.length !== 4) return false
  const octets = parts.map((p) => Number(p))
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false
  const [a, b, c] = octets
  if (a === 0 || a === 10 || a === 127) return false
  if (a === 100 && b >= 64 && b <= 127) return false // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return false // link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false // IETF / TEST-NET-1
  if (a === 192 && b === 168) return false // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return false // benchmarking
  if (a === 198 && b === 51 && c === 100) return false // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false // TEST-NET-3
  if (a >= 224) return false // multicast & reserved
  return true
}

function expandIpv6(ip: string): number[] | null {
  const clean = ip.toLowerCase().split('%')[0]
  if (!clean.includes(':')) return null
  const [leftRaw, rightRaw, extra] = clean.split('::')
  if (extra !== undefined) return null
  const parsePart = (part: string): number[] | null => {
    if (!part) return []
    const items = part.split(':')
    const out: number[] = []
    for (let i = 0; i < items.length; i++) {
      const seg = items[i]
      if (seg.includes('.')) {
        if (i !== items.length - 1 || !isIP(seg)) return null
        const oct = seg.split('.').map(Number)
        out.push((oct[0] << 8) | oct[1], (oct[2] << 8) | oct[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(seg)) return null
        out.push(Number.parseInt(seg, 16))
      }
    }
    return out
  }
  const left = parsePart(leftRaw)
  const right = rightRaw !== undefined ? parsePart(rightRaw) : []
  if (!left || !right) return null
  if (rightRaw === undefined) return left.length === 8 ? left : null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

export function isPublicIp(ip: string): boolean {
  const kind = isIP(ip)
  if (kind === 4) return isPublicIpv4(ip)
  if (kind !== 6) return false
  const groups = expandIpv6(ip)
  if (!groups) return false
  // Unspecified :: or loopback ::1
  if (groups.slice(0, 7).every((g) => g === 0) && (groups[7] === 0 || groups[7] === 1)) return false
  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96 or NAT64 64:ff9b::/96
  const isV4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff
  const isV4Compat = groups.slice(0, 6).every((g) => g === 0)
  const isNat64 = groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)
  if (isV4Mapped || isV4Compat || isNat64) {
    const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`
    return isPublicIpv4(v4)
  }
  const first = groups[0]
  if ((first & 0xfe00) === 0xfc00) return false // ULA fc00::/7
  if ((first & 0xffc0) === 0xfe80) return false // link-local fe80::/10
  if ((first & 0xff00) === 0xff00) return false // multicast ff00::/8
  if (first === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return false // discard 100::/64
  if (first === 0x2001 && groups[1] === 0x0db8) return false // documentation 2001:db8::/32
  return true
}

export function parseNodeTarget(target: string): { host: string; port: number } | null {
  if (!/^[a-z0-9.-]+:\d{1,5}$/i.test(target)) return null
  const idx = target.lastIndexOf(':')
  const host = target.slice(0, idx)
  const port = Number(target.slice(idx + 1))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

export function isAllowedNodeRpc(calls: unknown): boolean {
  const list = Array.isArray(calls) ? calls : [calls]
  return (
    list.length > 0 &&
    list.every(
      (c) =>
        typeof c === 'object' &&
        c !== null &&
        typeof (c as { method?: unknown }).method === 'string' &&
        ALLOWED_ZGS_METHODS.has((c as { method: string }).method)
    )
  )
}

async function isPublicTargetHost(host: string): Promise<boolean> {
  if (isIP(host)) return isPublicIp(host)
  try {
    const addrs = await lookup(host, { all: true, verbatim: true })
    return addrs.length > 0 && addrs.every((a) => isPublicIp(a.address))
  } catch {
    return false
  }
}

let nodes = new Set<string>()
let fetchedAt = 0
let refreshing: Promise<void> | null = null

async function refreshNodes(): Promise<void> {
  const lists = await Promise.all(
    INDEXERS.map(async (url) => {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'indexer_getShardedNodes', params: [] }),
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        })
        const { result } = (await res.json()) as { result?: { trusted?: { url: string }[] | null } }
        return (result?.trusted ?? []).map((n) => n.url)
      } catch {
        return []
      }
    })
  )
  const next = new Set(lists.flat().flatMap((u) => /^http:\/\/([^/]+)\/?$/.exec(u)?.[1] ?? []))
  if (next.size > 0) nodes = next
  fetchedAt = Date.now()
}

async function isKnownNode(target: string): Promise<boolean> {
  const age = Date.now() - fetchedAt
  if (age > NODES_TTL_MS || (!nodes.has(target) && age > MISS_REFRESH_MS)) {
    refreshing ??= refreshNodes().finally(() => (refreshing = null))
    await refreshing
  }
  return nodes.has(target)
}

const deny = (status: number) => new Response(null, { status })

export async function POST(request: Request): Promise<Response> {
  const target = new URL(request.url).searchParams.get('target') ?? ''
  const parsed = parseNodeTarget(target)
  if (!parsed) return deny(404)
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY) return deny(413)

  const body = await request.text()
  if (body.length > MAX_BODY) return deny(413)
  let calls: unknown
  try {
    calls = JSON.parse(body)
  } catch {
    return deny(400)
  }
  if (!isAllowedNodeRpc(calls)) return deny(403)
  if (!(await isKnownNode(target))) return deny(403)
  if (!(await isPublicTargetHost(parsed.host))) return deny(403)

  let up: Response
  try {
    up = await fetch(`http://${parsed.host}:${parsed.port}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)]),
    })
  } catch {
    return deny(502)
  }
  return new Response(up.body, {
    status: up.status,
    headers: {
      'content-type': 'application/json',
      'x-content-type-options': 'nosniff',
      'x-0gdrive-relay': '1',
    },
  })
}
