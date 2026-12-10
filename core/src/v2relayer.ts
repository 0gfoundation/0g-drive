import { ethers } from 'ethers'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha256'

/**
 * 0G Storage V2 through the relayer's HTTP API, as 0G's SDK guide
 * describes it for web pages ("From a browser: the relayer's HTTP API" in
 * @0glabs/0g-storage-v2-ts-sdk's README; the SDK itself runs in Node only).
 *
 * The relayer takes each upload once over HTTPS and writes every replica;
 * downloads are open. What changes state, and listing and standing, carries
 * an EIP-712 statement signed by a storage key of the account that owns and
 * pays for the file (Upload, Delete, HotDownload, List, Standing), accepted
 * within 15 minutes of signedAt on the relayer's clock, so a long upload
 * signs again. The drive's key is derived from the drive master key (see
 * v2account.ts) and registered in the user's account (accountservice.ts),
 * so nothing prompts. scripts/test-v2-sdk.mjs holds this client to the SDK.
 *
 * Browser-only APIs it needs (fetch, Blob, WebCrypto) are in Node 22 too.
 */

export interface V2Network {
  relayer: string
  chainId: number
  /** the StoragePayouts contract: statements are signed for it (never taken from the relayer) */
  storagePayouts: string
  /** the 0G account service, where storage keys are registered (accountservice.ts) */
  accountService: string
  /** for checking a smart-account wallet's signature (ERC-1271) */
  rpc: string
}

/** Storage v0.2.0 on Galileo (release 2026-12-07; v0.1.5's files and balances did not carry over). */
export const V2_TESTNET: V2Network = {
  relayer: 'https://galileo-storage-v2-relayer.0g.ai',
  chainId: 16602,
  storagePayouts: '0xcc1C3838D7E0DD987780fff7f28EAC7c70C5489b',
  accountService: 'https://galileo-account-server.0g.ai',
  rpc: 'https://evmrpc-testnet.0g.ai',
}

export interface RelayerInfo {
  chunkSize: number
  maxFileSize: number
  maxChunksPerFile: number
  maxPartBytes: number
  replicas: number
  domain: { name: string; version: string; chainId: number; verifyingContract: string }
}

/** A key's standing: the account service's verdict, never the balance. */
export interface Standing {
  accountId: string
  principalId: string
  keyId: string
  verdict: 'serve' | 'stop'
  reason?: string
  resetsAt?: number
  /** what the key's budgets and a sponsor's cap leave, micro-USD; absent with none set */
  allowanceMicros?: number
}

/** Something that signs EIP-712 typed data: an ethers Wallet. */
export interface StatementSigner {
  address: string
  signTypedData(
    domain: ethers.TypedDataDomain,
    types: Record<string, ethers.TypedDataField[]>,
    value: Record<string, unknown>
  ): Promise<string>
}

/** A relayer refusal: its JSON body ({code, reason, message, retry, …}) and status. */
export class RelayerError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, any>,
    readonly retryAfterMs = 0
  ) {
    super(body.message ?? body.reason ?? `relayer answered ${status}`)
  }
  get retry(): boolean {
    return this.body.retry === true
  }
  get reason(): string | undefined {
    return this.body.reason ?? this.body.code
  }
  /** for reason ACCOUNT: why the account service refused (no_funds, runway, email_required, key_unknown, …) */
  get accountReason(): string | undefined {
    return this.body.accountReason
  }
}

type Range = [number, number]
type Moved = [number, string][]

const TYPES = {
  Upload: [
    { name: 'dataHash', type: 'bytes32' },
    { name: 'fileSize', type: 'uint64' },
    { name: 'signedAt', type: 'uint64' },
  ],
  Delete: [
    { name: 'dataHash', type: 'bytes32' },
    { name: 'signedAt', type: 'uint64' },
  ],
  // asks for a hot-node ticket, which bills the signer per byte served
  HotDownload: [
    { name: 'dataHash', type: 'bytes32' },
    { name: 'signedAt', type: 'uint64' },
  ],
  // the key's standing (serve or stop), and the listing of its account's files
  Standing: [{ name: 'signedAt', type: 'uint64' }],
  List: [{ name: 'signedAt', type: 'uint64' }],
}

/** Statements are good for 15 minutes either side; sign again well before. */
const RESIGN_AFTER_S = 10 * 60
const MAX_TRIES = 6

/**
 * The relayer serves downloads free but paced: at most 2 in flight per
 * client address (a third is refused 429) and 5 MiB/s. Every free read
 * from this page waits for one of these slots; small reads (a root's first
 * bytes, a listing) go before whole files, so a big download never holds
 * up opening the drive behind it for long.
 */
const FREE_IN_FLIGHT = 2
/** a read of at most this many bytes goes before larger ones */
const SMALL_READ = 1024 * 1024

class Slots {
  private free: number
  private waiting: { small: (() => void)[]; large: (() => void)[] } = { small: [], large: [] }

  constructor(n: number) {
    this.free = n
  }

  /** Resolves with a release once a slot is ours. */
  async take(small: boolean): Promise<() => void> {
    if (this.free > 0) this.free--
    else await new Promise<void>((r) => this.waiting[small ? 'small' : 'large'].push(r))
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.waiting.small.shift() ?? this.waiting.large.shift()
      if (next) next()
      else this.free++
    }
  }
}

const freeReads = new Slots(FREE_IN_FLIGHT)

/** A free read refused for the address's reads in flight passes once one ends. */
const freeTransient = (e: unknown) => (e instanceof RelayerError ? e.retry || e.status === 429 : e instanceof TypeError)

/** A hot ticket: the URL a hot node serves the file at, billed to the signer. */
export interface HotTicket {
  url: string
  providerId: string
  fileSize: number
  chunkSize: number
  /** ms since the epoch */
  expiresAt: number
}

/**
 * A hot download that can't be made: the account's storage balance is under
 * the hot minimum (402), no hot node is free, or the nodes tried failed it.
 * The free path still serves the file. `pauseMs`: how long to leave hot
 * downloads alone before trying again.
 */
export class HotUnavailable extends Error {
  constructor(
    message: string,
    readonly pauseMs: number
  ) {
    super(message)
    this.name = 'HotUnavailable'
  }
}

/** hot nodes tried for one download before it is left to the free path */
const HOT_PROVIDERS = 3
/** a hot node's headers, and then each piece of its stream, come within this: else the stream is cut (and resumed) */
const HOT_IDLE_TIMEOUT_MS = 30_000
/** after the account refused a hot read (no funds, a budget, an unknown key), hot downloads are left alone this long */
const HOT_PAUSE_UNFUNDED_MS = 10 * 60_000
/** after no hot node could serve, at least this long */
const HOT_PAUSE_BUSY_MS = 60_000

const STORAGEKEY_INFO = '0gdrive/storagekey/v2'
/**
 * The storage account's key, derived from the drive master key under its
 * own label: whoever holds the drive key (restored by signature, password
 * or key file) has its account, and nothing prompts per upload. Its
 * address owns and pays for the drive's files.
 */
export function deriveStorageKey(masterKey: Uint8Array): ethers.Wallet {
  return new ethers.Wallet(ethers.hexlify(hkdf(sha256, masterKey, undefined, STORAGEKEY_INFO, 32)))
}

/** how many read-only keys a drive can go through: each revoked one is spent (an address registers once, ever) */
export const READ_KEY_SLOTS = 8
/**
 * The drive's read-only account key in `slot` (D54), derived from the
 * drive master key like the storage key: every device holding the drive
 * key has it, and it reads the account's balance without a sign-in.
 */
export function deriveReadKey(masterKey: Uint8Array, slot: number): ethers.Wallet {
  return new ethers.Wallet(ethers.hexlify(hkdf(sha256, masterKey, undefined, `0gdrive/readkey/v1/${slot}`, 32)))
}

const digest = async (...parts: BlobPart[]) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', await new Blob(parts).arrayBuffer()))
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

function merkleRoot(leaves: Uint8Array[]): Uint8Array {
  if (leaves.length === 0) return new Uint8Array(32)
  if (leaves.length === 1) return leaves[0]
  let k = 1
  while (k * 2 < leaves.length) k *= 2 // split at the largest power of two below the count
  const node = new Uint8Array(65)
  node[0] = 1
  node.set(merkleRoot(leaves.slice(0, k)), 1)
  node.set(merkleRoot(leaves.slice(k)), 33)
  return sha256(node)
}

/**
 * Bytes to upload: a Blob, or anything that reads ranges of itself (e.g. a
 * file encrypted as it is read, so a big one is never held in memory).
 */
export interface ByteSource {
  size: number
  slice(from: number, to: number): Blob | Promise<Uint8Array>
}

/**
 * A Blob's V2 data hash (64 hex digits, no 0x) and its chunk hashes:
 * leaf = SHA-256(0x00 ‖ chunk), an RFC 6962 tree over the leaves, and
 * dataHash = SHA-256(0x02 ‖ u64be(chunkSize) ‖ u64be(size) ‖ root).
 */
export async function hashBlob(blob: ByteSource, chunkSize: number): Promise<{ dataHash: string; leaves: Uint8Array[] }> {
  const leaves: Uint8Array[] = []
  for (let at = 0; at < blob.size; at += chunkSize)
    leaves.push(await digest(Uint8Array.of(0), (await blob.slice(at, Math.min(at + chunkSize, blob.size))) as BlobPart))
  const sizes = new DataView(new ArrayBuffer(16))
  sizes.setBigUint64(0, BigInt(chunkSize))
  sizes.setBigUint64(8, BigInt(blob.size))
  return { dataHash: toHex(await digest(Uint8Array.of(2), sizes, merkleRoot(leaves) as BlobPart)), leaves }
}

function base64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const backoff = (attempt: number, hintMs: number) => Math.max(hintMs, Math.min(500 * 2 ** attempt, 15_000))

/** [from, to) ranges of `range` not covered by `done`. */
function subtract([from, to]: Range, done: Range[]): Range[] {
  const left: Range[] = []
  let at = from
  for (const [a, b] of [...done].sort((x, y) => x[0] - y[0])) {
    if (b <= at || a >= to) continue
    if (a > at) left.push([at, a])
    at = Math.max(at, b)
  }
  if (at < to) left.push([at, to])
  return left
}

export interface RelayerUploadOptions {
  /** chunks per part (default: 16, 16 MiB at 1 MiB chunks) */
  partChunks?: number
  /** parts in flight (default 4; the relayer allows 8 per account) */
  parallel?: number
  onProgress?: (sentBytes: number, totalBytes: number) => void
  /** an earlier upload of these bytes was interrupted: find what it stored first */
  resume?: boolean
  /** called with the data hash once it's computed, before the upload begins */
  onHashed?: (dataHash: string) => void
  /**
   * Begin now, but send nothing until this resolves; if it rejects, the
   * upload fails with its error, never completed (so never listed: the
   * relayer drops the reservation).
   */
  after?: Promise<unknown>
}

export interface RelayerUploadResult {
  dataHash: string
  fileId?: string
  dedup: boolean
  /** times a statement was signed: once, plus once per 10 minutes */
  signatures: number
  /** part requests sent, retries included */
  partRequests: number
}

export class RelayerClient {
  /** relayer clock minus ours, in seconds, from its Date header */
  private skewS = 0
  private infoP?: Promise<RelayerInfo>

  constructor(readonly net: V2Network = V2_TESTNET) {}

  private now() {
    return Math.floor(Date.now() / 1000) + this.skewS
  }

  private noteDate(res: Response) {
    const date = Date.parse(res.headers.get('date') ?? '')
    if (!Number.isNaN(date)) this.skewS = Math.round((date - Date.now()) / 1000)
  }

  /** One request; its JSON, or a RelayerError. */
  private async call<T>(method: string, path: string, init: { headers?: Record<string, string>; body?: BodyInit } = {}): Promise<T> {
    const res = await fetch(this.net.relayer + path, { method, ...init })
    this.noteDate(res)
    const text = await res.text()
    let body: any = {}
    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      // a 502–504 from the load balancer is not the API's JSON, and may pass later
      body = { message: text.slice(0, 200) || res.statusText, retry: res.status >= 502 && res.status <= 504 }
    }
    if (!res.ok) throw new RelayerError(res.status, body, Number(res.headers.get('retry-after') ?? 0) * 1000)
    return body as T
  }

  /** `call`, again while the refusal says it may pass later or the connection dropped. */
  private async retrying<T>(what: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await what()
      } catch (e) {
        const transient = e instanceof RelayerError ? e.retry : e instanceof TypeError // fetch: network error
        if (!transient || attempt + 1 >= MAX_TRIES) throw e
        await sleep(backoff(attempt, e instanceof RelayerError ? e.retryAfterMs : 0))
      }
    }
  }

  /** GET /v1/info, checked against the domain we sign under. */
  info(): Promise<RelayerInfo> {
    this.infoP ??= this.retrying(() => this.call<RelayerInfo>('GET', '/v1/info')).then((info) => {
      const d = info.domain
      if (d.chainId !== this.net.chainId || d.verifyingContract.toLowerCase() !== this.net.storagePayouts.toLowerCase())
        throw new Error(`relayer signs for chain ${d.chainId} / ${d.verifyingContract}, not ${this.net.chainId} / ${this.net.storagePayouts}`)
      return info
    })
    this.infoP.catch(() => (this.infoP = undefined))
    return this.infoP
  }

  private domain(): ethers.TypedDataDomain {
    return { name: '0G Storage', version: '1', chainId: this.net.chainId, verifyingContract: this.net.storagePayouts }
  }

  /** The headers carrying a signed statement; V normalized to 0/1. */
  async sign(signer: StatementSigner, kind: keyof typeof TYPES, value: Record<string, unknown>) {
    const signedAt = this.now()
    const sig = await signer.signTypedData(this.domain(), { [kind]: TYPES[kind] }, { ...value, signedAt })
    const v = parseInt(sig.slice(130), 16) % 27
    return { signedAt, headers: { 'X-0G-Signature': sig.slice(0, 130) + v.toString(16).padStart(2, '0'), 'X-0G-Signed-At': String(signedAt) } }
  }

  /** Store bytes for the signer's account. Resumes what an earlier, interrupted upload of the same bytes stored. */
  async upload(signer: StatementSigner, blob: ByteSource, opts: RelayerUploadOptions = {}): Promise<RelayerUploadResult> {
    const info = await this.info()
    if (blob.size > info.maxFileSize) throw new Error(`${blob.size} bytes is over the relayer's ${info.maxFileSize}-byte file limit`)
    const { dataHash, leaves } = await hashBlob(blob, info.chunkSize)
    opts.onHashed?.(dataHash)
    const partChunks = Math.max(1, Math.min(opts.partChunks ?? 16, Math.floor(info.maxPartBytes / info.chunkSize)))
    const parallel = Math.max(1, Math.min(opts.parallel ?? 4, 8))
    const chunkHashes = base64(new Uint8Array(await new Blob(leaves as BlobPart[]).arrayBuffer()))
    const result: RelayerUploadResult = { dataHash, dedup: false, signatures: 0, partRequests: 0 }

    let auth = { signedAt: 0, headers: {} as Record<string, string> }
    const fresh = async () => {
      if (this.now() - auth.signedAt > RESIGN_AFTER_S) {
        auth = await this.sign(signer, 'Upload', { dataHash: '0x' + dataHash, fileSize: blob.size })
        result.signatures++
      }
      return auth.headers
    }
    // a statement refused as expired means our clock was off: noteDate has corrected it
    const signedCall = async <T>(send: (h: Record<string, string>) => Promise<T>): Promise<T> => {
      try {
        return await send(await fresh())
      } catch (e) {
        if (!(e instanceof RelayerError && e.reason === 'AUTHORIZATION_EXPIRED')) throw e
        auth.signedAt = 0
        return send(await fresh())
      }
    }

    const moved: Moved = []
    const begin = (resume: boolean) =>
      this.retrying(() =>
        signedCall((h) =>
          this.call<{ fileId: string; dedup: boolean; completed: boolean; capability?: string; missing: Range[] }>('POST', '/v1/uploads', {
            headers: { ...h, 'Content-Type': 'application/json' },
            body: JSON.stringify({ fileSize: blob.size, dataHash, chunkHashes, ...(resume ? { resume: true, moved } : {}) }),
          })
        )
      )
    let begun = await begin(opts.resume ?? false)
    result.fileId = begun.fileId
    await opts.after
    // a first begin's dedup is content stored before; with `completed`, this upload's own earlier parts
    if (begun.dedup) return { ...result, dedup: !begun.completed }

    let sent = 0
    const chunkBytes = (r: Range) => Math.min(r[1] * info.chunkSize, blob.size) - r[0] * info.chunkSize
    const done = blob.size - begun.missing.reduce((n, r) => n + chunkBytes(r), 0)
    opts.onProgress?.(done, blob.size)

    /** Send `ranges` in parts, `parallel` at a time; a part cut short is sent again from where it stopped. */
    const sendRanges = async (ranges: Range[]) => {
      const queue: Range[] = ranges.flatMap(([from, to]) => {
        const parts: Range[] = []
        for (let i = from; i < to; i += partChunks) parts.push([i, Math.min(to, i + partChunks)])
        return parts
      })
      let stale = false
      const worker = async () => {
        let failures = 0
        for (let part = queue.shift(); part && !stale; part = queue.shift()) {
          try {
            result.partRequests++
            const body = (await blob.slice(part[0] * info.chunkSize, Math.min(part[1] * info.chunkSize, blob.size))) as BodyInit
            const answer = await signedCall((h) =>
              this.call<{ stored: Range[]; moved: Moved }>('PUT', `/v1/uploads/${begun.fileId}/chunks/${part![0]}`, {
                headers: { ...h, 'X-0G-Capability': begun.capability!, 'Content-Type': 'application/octet-stream' },
                body,
              })
            )
            moved.push(...answer.moved)
            sent += chunkBytes(part)
            opts.onProgress?.(done + sent, blob.size)
            failures = 0
          } catch (e) {
            if (e instanceof RelayerError && (e.reason === 'CAPABILITY_STALE' || e.reason === 'NOT_PENDING')) {
              stale = true
              return
            }
            const transient = e instanceof RelayerError ? e.retry : e instanceof TypeError
            if (!transient || ++failures >= MAX_TRIES) throw e
            if (e instanceof RelayerError) {
              moved.push(...((e.body.moved as Moved) ?? []))
              const stored: Range[] = e.body.stored ?? []
              queue.unshift(...subtract(part, stored))
              sent += chunkBytes(part) - subtract(part, stored).reduce((n, r) => n + chunkBytes(r), 0)
            } else queue.unshift(part)
            await sleep(backoff(failures, e instanceof RelayerError ? e.retryAfterMs : 0))
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, worker))
      return !stale
    }

    for (let round = 0; ; round++) {
      if (!(await sendRanges(begun.missing))) {
        // the write permission went stale: begin again, resuming, and send what is still missing
        if (round >= MAX_TRIES) throw new Error('upload kept losing its write permission')
        begun = await begin(true)
        if (begun.dedup) return result
        continue
      }
      try {
        const r = await this.retrying(() =>
          signedCall((h) =>
            this.call<{ fileId: string }>('POST', `/v1/uploads/${begun.fileId}/complete`, {
              headers: { ...h, 'Content-Type': 'application/json' },
              body: JSON.stringify({ moved }),
            })
          )
        )
        result.fileId = r.fileId
        return result
      } catch (e) {
        if (!(e instanceof RelayerError && e.reason === 'INCOMPLETE') || round >= MAX_TRIES) throw e
        begun = { ...begun, missing: e.body.missing ?? [] }
      }
    }
  }

  /**
   * Read a file by its data hash. A download cut midway resumes from the
   * last byte received, held to the same content by If-Match. `size`, when
   * the caller knows it (the drive's manifest does), also catches a body cut
   * short by something between us and the relayer.
   */
  async download(
    dataHash: string,
    opts: { size?: number; onProgress?: (got: number, total: number) => void } = {}
  ): Promise<{ blob: Blob; resumes: number }> {
    const parts: Uint8Array[] = []
    let got = 0
    let total = opts.size ?? -1
    let resumes = 0
    const etag = `"${dataHash}"`
    for (let attempt = 0; ; attempt++) {
      const release = await freeReads.take(total >= 0 && total - got <= SMALL_READ)
      try {
        const res = await fetch(`${this.net.relayer}/v1/files/${dataHash}`, {
          headers: got ? { Range: `bytes=${got}-`, 'If-Match': etag } : {},
        })
        this.noteDate(res)
        if (!res.ok) {
          const body = await res.json().catch(() => ({}))
          throw new RelayerError(res.status, body, Number(res.headers.get('retry-after') ?? 0) * 1000)
        }
        if (total < 0) total = Number(res.headers.get('content-length'))
        const reader = res.body!.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          parts.push(value)
          got += value.length
          opts.onProgress?.(got, total)
        }
        if (got < total) throw new TypeError('download ended early')
        return { blob: new Blob(parts as BlobPart[]), resumes }
      } catch (e) {
        if (!freeTransient(e) || attempt + 1 >= MAX_TRIES) throw e
        if (got) resumes++
        release()
        await sleep(backoff(attempt, e instanceof RelayerError ? e.retryAfterMs : 0))
      } finally {
        release()
      }
    }
  }

  /** A file's first `n` bytes (fewer when it is shorter). */
  async head(dataHash: string, n: number): Promise<Uint8Array> {
    for (let attempt = 0; ; attempt++) {
      const release = await freeReads.take(true)
      try {
        const res = await fetch(`${this.net.relayer}/v1/files/${dataHash}`, { headers: { Range: `bytes=0-${n - 1}` } })
        this.noteDate(res)
        if (!res.ok) {
          const body = await res.json().catch(() => ({}))
          throw new RelayerError(res.status, body, Number(res.headers.get('retry-after') ?? 0) * 1000)
        }
        return new Uint8Array(await res.arrayBuffer()).slice(0, n)
      } catch (e) {
        if (!freeTransient(e) || attempt + 1 >= MAX_TRIES) throw e
        release()
        await sleep(backoff(attempt, e instanceof RelayerError ? e.retryAfterMs : 0))
      } finally {
        release()
      }
    }
  }

  /**
   * A ticket to the file on a hot node (not one of `avoid`'s providers),
   * signed for: the signer pays for every byte the node serves on it.
   */
  async hotTicket(signer: StatementSigner, dataHash: string, avoid: string[] = []): Promise<HotTicket> {
    const send = async () =>
      this.call<{ url: string; providerId: string | number; fileSize: number; chunkSize: number; expiresAt: number }>('POST', `/v1/hot/0x${dataHash}`, {
        headers: { ...(await this.sign(signer, 'HotDownload', { dataHash: '0x' + dataHash })).headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(avoid.length ? { avoid } : {}),
      })
    let t
    try {
      t = await this.retrying(async () => {
        try {
          return await send()
        } catch (e) {
          // expired: our clock was off, and noteDate has corrected it
          if (e instanceof RelayerError && e.reason === 'AUTHORIZATION_EXPIRED') return send()
          if (e instanceof RelayerError && e.reason === 'NO_HOT_NODE') throw new HotUnavailable('no hot node is free', Math.max(e.retryAfterMs, HOT_PAUSE_BUSY_MS))
          throw e
        }
      })
    } catch (e) {
      // the account can't pay for it (no funds, a budget, hot reads off) or doesn't know the key: read free for a while
      if (e instanceof RelayerError && (e.status === 402 || e.reason === 'ACCOUNT'))
        throw new HotUnavailable(`the account refused a hot read (${e.accountReason ?? e.reason})`, HOT_PAUSE_UNFUNDED_MS)
      throw e
    }
    const url = new URL(t.url)
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error(`a hot ticket for ${url.protocol}: not https`)
    return { url: t.url, providerId: String(t.providerId), fileSize: t.fileSize, chunkSize: t.chunkSize, expiresAt: t.expiresAt * 1000 }
  }

  /**
   * Read a file from a hot node, paid per byte from the signer's storage
   * balance: a ticket, then the node's stream, resumed where it was cut
   * (the same ETag as the relayer's). A node that fails before sending
   * anything is left for the next one in rank, up to HOT_PROVIDERS. The
   * whole is checked against its data hash, since a hot node is run by a
   * third party. What can't be done this way throws HotUnavailable (the
   * free path still serves the file), or a 404 as RelayerError.
   */
  async hotDownload(
    signer: StatementSigner,
    dataHash: string,
    opts: { onProgress?: (got: number, total: number) => void } = {}
  ): Promise<{ blob: Blob; nodes: number }> {
    const avoid: string[] = []
    let ticket = await this.hotTicket(signer, dataHash)
    const parts: Uint8Array[] = []
    let got = 0
    let cuts = 0
    for (;;) {
      const before = got
      const abort = new AbortController()
      let timer = setTimeout(() => abort.abort(), HOT_IDLE_TIMEOUT_MS)
      const alive = () => {
        clearTimeout(timer)
        timer = setTimeout(() => abort.abort(), HOT_IDLE_TIMEOUT_MS)
      }
      let refusal: RelayerError | null = null
      try {
        const res = await fetch(ticket.url, {
          headers: got ? { Range: `bytes=${got}-`, 'If-Match': `"${dataHash}"` } : {},
          signal: abort.signal,
        })
        alive()
        if (!res.ok) {
          const body = await res.json().catch(() => ({}))
          refusal = new RelayerError(res.status, body, Number(res.headers.get('retry-after') ?? 0) * 1000)
          throw refusal
        }
        const reader = res.body!.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          alive()
          parts.push(value)
          got += value.length
          opts.onProgress?.(got, ticket.fileSize)
        }
        clearTimeout(timer)
        if (got < ticket.fileSize) throw new TypeError('hot download ended early')
        break
      } catch (e) {
        clearTimeout(timer)
        if (refusal?.status === 404) throw refusal
        if (refusal && ![401, 429, 503].includes(refusal.status) && refusal.status < 500) throw new HotUnavailable(`hot node refused: ${refusal.message}`, HOT_PAUSE_BUSY_MS)
        // a stream that brought bytes resumes at once on the same node
        if (got > before && ++cuts <= MAX_TRIES) continue
        // an expired ticket is renewed for the same node; anything else leaves the node
        if (refusal?.reason !== 'TICKET_EXPIRED') {
          avoid.push(ticket.providerId)
          if (avoid.length >= HOT_PROVIDERS) throw new HotUnavailable(`hot nodes tried: ${avoid.length}, the last failing (${(e as Error).message})`, HOT_PAUSE_BUSY_MS)
        }
        const next = await this.hotTicket(signer, dataHash, avoid)
        if (next.fileSize !== ticket.fileSize) throw new Error('hot tickets disagree on the file size')
        ticket = next
      }
    }
    const blob = new Blob(parts as BlobPart[])
    if ((await hashBlob(blob, ticket.chunkSize)).dataHash !== dataHash) throw new HotUnavailable('a hot node served bytes that are not the file', HOT_PAUSE_BUSY_MS)
    return { blob, nodes: avoid.length + 1 }
  }

  /**
   * Have a hot node cache a file now (it fills the whole file on any read
   * that misses), so a later hot read is fast: one byte, paid as one byte.
   */
  async warm(signer: StatementSigner, dataHash: string): Promise<void> {
    const { url } = await this.hotTicket(signer, dataHash)
    const res = await fetch(url, { headers: { Range: 'bytes=0-0' } })
    await res.arrayBuffer().catch(() => undefined)
    if (!res.ok) throw new HotUnavailable(`hot node answered ${res.status}`, HOT_PAUSE_BUSY_MS)
  }

  /** List and Standing statements serve 15 minutes: one per signer, reused for 10 */
  private reads = new Map<string, Promise<{ signedAt: number; headers: Record<string, string> }>>()
  private async readAuth(signer: StatementSigner, kind: 'List' | 'Standing') {
    const k = `${kind}:${signer.address.toLowerCase()}`
    const held = await this.reads.get(k)?.catch(() => undefined)
    if (held && this.now() - held.signedAt <= RESIGN_AFTER_S) return held.headers
    const p = this.sign(signer, kind, {})
    this.reads.set(k, p)
    return (await p).headers
  }

  /** A signed read (List, Standing); headers past the relayer's window (its clock) are signed again once. */
  private async signedRead<T>(signer: StatementSigner, kind: 'List' | 'Standing', path: string): Promise<T> {
    return this.retrying(async () => {
      try {
        return await this.call<T>('GET', path, { headers: await this.readAuth(signer, kind) })
      } catch (e) {
        if (!(e instanceof RelayerError && e.reason === 'AUTHORIZATION_EXPIRED')) throw e
        this.reads.delete(`${kind}:${signer.address.toLowerCase()}`)
        return this.call<T>('GET', path, { headers: await this.readAuth(signer, kind) })
      }
    })
  }

  /** The signer's account's available files, newest first (the whole account's: every key of it lists the same). */
  list(signer: StatementSigner, opts: { limit?: number; before?: string } = {}) {
    const q = new URLSearchParams({ limit: String(opts.limit ?? 100), ...(opts.before ? { before: opts.before } : {}) })
    return this.signedRead<{ files: { fileId: string; dataHash: string; fileSize: number; availableAt: number }[]; next?: string }>(
      signer,
      'List',
      `/v1/files?${q}`
    )
  }

  /**
   * The signer's standing at the account service: `serve`, or `stop` with
   * a reason. A key not registered is refused (401, key_unknown).
   */
  standing(signer: StatementSigner) {
    return this.signedRead<Standing>(signer, 'Standing', '/v1/standing')
  }

  /** Delete one of the signer's files: billing stops and its copies are erased. */
  async delete(signer: StatementSigner, dataHash: string) {
    const send = async () =>
      this.call<{ fileId: string; deletedAt: number; deletedNow: boolean; erasing: boolean }>('DELETE', `/v1/files/${dataHash}`, {
        headers: (await this.sign(signer, 'Delete', { dataHash: '0x' + dataHash })).headers,
      })
    return this.retrying(async () => {
      try {
        return await send()
      } catch (e) {
        // expired (our clock: noteDate corrected it), or signed before the
        // upload on the relayer's clock (a file deleted the second it was
        // stored): sign again a moment later
        if (e instanceof RelayerError && (e.reason === 'AUTHORIZATION_EXPIRED' || e.reason === 'AUTHORIZATION_MISMATCH')) {
          if (e.reason === 'AUTHORIZATION_MISMATCH') await sleep(2000)
          return send()
        }
        throw e
      }
    })
  }
}
