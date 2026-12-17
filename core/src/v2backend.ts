import type { ethers } from 'ethers'
import { cryptAt, newEciesHeader, newSymmetricHeader, parseEncryptionHeader } from '@0gfoundation/0g-storage-ts-sdk'
import { decryptDownloaded } from './storage.js'
import { hexToBytes } from './keystore.js'
import type { DownloadOpts, DownloadResult, EncryptionInput, FileMeta } from './types.js'
import type { DriveBackend, FileUpload, ManifestWrite, StoredRef, UploadFilesOpts, UploadFilesResult } from './backend.js'
import { RelayerClient, RelayerError, type ByteSource, type ReadAccess, type StatementSigner } from './v2relayer.js'

/**
 * The drive's current listings: which stored version of each, by key. A
 * change uploads its new listings, then a new root naming them; until the
 * root is stored, nothing of the change shows (one change is all or none).
 */
interface Root {
  v: 1
  /** one more than the root it replaced */
  seq: number
  at: number
  listings: Record<string, ListingRef>
  /**
   * What this root made obsolete: the root it replaced and the listing
   * versions it replaced. They are deleted (rent stops) one change later,
   * so a reader still on the previous root can finish reading it.
   */
  retired: string[]
  /**
   * The roots this one was built on, nearest first (its base, that one's
   * base, …; at most LINEAGE). A change sees its root here once a later
   * change is made on top of it. Absent on roots stored before (their base
   * is retired[0]).
   */
  lineage?: string[]
}

interface ListingRef {
  /** data hash, 64 hex digits */
  h: string
  /** stored size */
  n: number
}

interface FoundRoot {
  root: Root
  hash: string
  /** the account card stored with it (public; see v2account.ts) */
  card: unknown
}

/** A change's listings didn't all store, so its root wasn't sent. */
class NotAllListed extends Error {}

/** A stored root, and its check against other devices' roots still to come. */
interface Commit {
  checked: Promise<void>
}

/**
 * The files a drive stored and may still have to delete itself: what it
 * began storing and hasn't seen named by its root yet, and what it failed
 * to delete. The sweep deletes from these alone. An account (a person's,
 * at the account service) may hold other drives' and other apps' files,
 * and its file list doesn't say which key stored what (D56).
 */
export interface StoredJournal {
  /** data hash (64 hex digits) → when it was added, ms */
  entries(): Map<string, number>
  add(hashes: string[]): void
  remove(hashes: string[]): void
}

/** A journal kept in memory: for one session (tests, scripts). */
export function memoryJournal(): StoredJournal {
  const m = new Map<string, number>()
  return {
    entries: () => new Map(m),
    add: (hs) => hs.forEach((h) => m.has(h) || m.set(h, Date.now())),
    remove: (hs) => hs.forEach((h) => m.delete(h)),
  }
}

export interface V2BackendOpts {
  onProgress?: (msg: string) => void
  /** what this drive stored, for the sweep (default: in memory, this session only) */
  journal?: StoredJournal
  /** files uploaded at once (each sends a few parts in parallel; the relayer allows 8 per account) */
  fileConcurrency?: number
  /** the account card to store with every root (v2account.ts); else the latest root's is kept */
  card?: unknown
  /** warm big uploads on a hot node (default true; see HOT_MIN_BYTES) */
  hot?: boolean
}

/**
 * A root file: this magic, the card's length (u32, big-endian), the card
 * (public JSON: anyone can find a drive account's card as its newest
 * root's), then the root, encrypted with the drive key.
 */
const ROOT_MAGIC = new TextEncoder().encode('0GDrive root v2\n')
const PREFIX_BYTES = ROOT_MAGIC.length + 4
/** a card is a few hundred bytes; this is a sanity bound */
const MAX_CARD_BYTES = 64 * 1024
/** listings uploaded at once */
const LISTING_CONCURRENCY = 3
/** files whose first bytes are read at once, looking for the newest root's card */
const CARD_LOOKAHEAD = 8
/** bytes encrypted at a time on reads of an EncryptedSource */
const ENC_PIECE = 4 * 1024 * 1024

/**
 * Uploads at least this big are warmed: a hot node caches the file at once,
 * so its first open is fast too. (Every read is a hot read since Storage
 * v0.4.0, D56; a small file fills the node quickly on its first read.)
 */
export const HOT_MIN_BYTES = 16 * 1024 * 1024
/** a just-stored file may not be readable by hash for a moment: warming tries again after these */
const WARM_RETRY_MS = [3000, 10_000, 30_000]

/** after storing a root, look for one stored at the same time this long after */
const VERIFY_AFTER_MS = 1000
/** a root read this recently is the base of a change without reading again (the check after catches a newer one) */
const FRESH_MS = 10_000
/** roots stored again over another device's, at most */
const MERGE_ROUNDS = 3
/** roots a root names as built on (Root.lineage) */
const LINEAGE = 8

type Progress = (got: number, total: number) => void
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const strip0x = (h: string) => h.replace(/^0x/i, '').toLowerCase()
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

/** The card length a root file's first bytes give, or null when it isn't a root. */
function cardLength(prefix: Uint8Array): number | null {
  if (prefix.length < PREFIX_BYTES || !sameBytes(prefix.subarray(0, ROOT_MAGIC.length), ROOT_MAGIC)) return null
  const n = new DataView(prefix.buffer, prefix.byteOffset).getUint32(ROOT_MAGIC.length)
  return n <= MAX_CARD_BYTES ? n : null
}

/** Not served: a file the listing still shows a moment after its delete. */
const isGone = (e: unknown) => e instanceof RelayerError && e.status === 404

/**
 * Listed files that couldn't be read while looking for a root: when none
 * is found, that's no answer. A file just deleted is listed a moment
 * longer, but every file unreadable at once (0G changing how files are
 * read, D56) looked the same, and "no drive" then offered to set up a
 * second one.
 */
export class AccountUnreadable extends Error {
  constructor(readonly unread: number) {
    super(`${unread} file${unread === 1 ? '' : 's'} in your 0G Storage account couldn’t be read just now, so whether it holds your drive isn’t known. Try again in a minute.`)
    this.name = 'AccountUnreadable'
  }
}

/** A listed file's first `n` bytes, or null when it's gone (deleted, the listing not caught up). */
async function headListed(relayer: RelayerClient, hash: string, n: number, signer: StatementSigner): Promise<Uint8Array | null> {
  try {
    return await relayer.head(hash, n, { signer })
  } catch (e) {
    if (isGone(e)) return null
    throw e
  }
}

function parseCard(bytes: Uint8Array): unknown {
  if (bytes.length === 0) return null
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return null
  }
}

/**
 * The newest root's card in the signer's account that `accept` takes (no
 * `accept`: the newest card), or else the newest card seen, so the caller
 * can say whose drive the account holds; null when the account has no
 * root. Listing needs a key of the account (a session key, on a new
 * device); the cards themselves are public. Pages through the whole
 * listing: a root buried under files whose change never stored is still found.
 */
export async function readAccountCard(
  relayer: RelayerClient,
  signer: StatementSigner,
  accept?: (card: unknown) => boolean | Promise<boolean>
): Promise<unknown> {
  let before: string | undefined
  let newest: unknown = null
  let unread = 0
  for (;;) {
    const page = await relayer.list(signer, { limit: 100, before })
    // roots by their first bytes: the newest file alone first (the root,
    // almost always: every change stores it last), then a few at a time
    const files = page.files.filter((f) => f.fileSize >= PREFIX_BYTES)
    for (let i = 0; i < files.length; ) {
      const batch = files.slice(i, i + (before === undefined && i === 0 ? 1 : CARD_LOOKAHEAD))
      i += batch.length
      const lengths = await Promise.all(
        batch.map(async (f) => {
          const prefix = await headListed(relayer, strip0x(f.dataHash), PREFIX_BYTES, signer)
          if (!prefix) unread++
          return prefix && cardLength(prefix)
        })
      )
      for (let at = 0; at < batch.length; at++) {
        if (lengths[at] === null) continue
        const head = await headListed(relayer, strip0x(batch[at].dataHash), PREFIX_BYTES + lengths[at]!, signer)
        if (!head) {
          unread++
          continue
        }
        const card = parseCard(head.subarray(PREFIX_BYTES))
        if (!accept || (await accept(card))) return card
        newest ??= card
      }
    }
    if (!page.next || page.files.length === 0) {
      if (unread > 0) throw new AccountUnreadable(unread)
      return newest
    }
    before = page.next
  }
}

/**
 * Bytes as stored: an encryption header (the SDK's, as on V1, so the same
 * decryption reads both), then the payload encrypted as it is read.
 */
class EncryptedSource implements ByteSource {
  readonly size: number
  private header: Uint8Array
  private nonce: Uint8Array
  private key: Uint8Array

  constructor(
    private plain: Blob,
    enc: EncryptionInput
  ) {
    const made = enc.type === 'aes256' ? { header: newSymmetricHeader(), key: enc.key } : newEciesHeader(enc.recipientPubKey)
    this.header = made.header.toBytes()
    this.nonce = made.header.nonce
    this.key = made.key
    this.size = this.header.length + plain.size
  }

  async slice(from: number, to: number): Promise<Uint8Array> {
    const out = new Uint8Array(to - from)
    const hl = this.header.length
    if (from < hl) out.set(this.header.subarray(from, Math.min(to, hl)))
    for (let at = Math.max(from, hl); at < to; at += ENC_PIECE) {
      const end = Math.min(to, at + ENC_PIECE)
      const piece = new Uint8Array(await this.plain.slice(at - hl, end - hl).arrayBuffer())
      cryptAt(this.key, this.nonce, at - hl, piece) // offsets are payload-relative
      out.set(piece, at - from)
    }
    return out
  }
}

const asBlob = (data: Blob | Uint8Array) => (data instanceof Uint8Array ? new Blob([data as BlobPart]) : data)

/**
 * 0G Storage V2 through the relayer (v2relayer.ts). No transactions: the
 * storage key (derived from the drive key, see v2account.ts) signs statements
 * locally, and the user's account at the 0G account service pays rent. See
 * D18 and D48 in docs/decisions.md.
 *
 * Listings are encrypted files; a root (also encrypted) names the current
 * version of each, and is found as the newest of the account's files that
 * starts with the root magic. Superseded versions are deleted a
 * change later, so the account doesn't pay rent for history.
 */
export class V2Backend implements DriveBackend {
  readonly kind = 'v2'
  private current: FoundRoot | null = null
  /** listing JSON by data hash (stored bytes never change) */
  private texts = new Map<string, string>()
  /** account files seen not to be roots */
  private notRoots = new Set<string>()
  /** one change at a time: each reads the latest root and replaces it, and is checked before the next starts */
  private writing: Promise<unknown> = Promise.resolve()
  /** when refresh last read the newest root */
  private refreshedAt = 0
  private card: unknown
  private journal: StoredJournal

  constructor(
    readonly relayer: RelayerClient,
    /** the storage account: owns and pays for the drive's files */
    private account: ethers.Wallet,
    /** Drive master key (32 bytes): listings and roots are encrypted with it. */
    private masterKey: Uint8Array,
    private opts: V2BackendOpts = {}
  ) {
    this.card = opts.card
    this.journal = opts.journal ?? memoryJournal()
  }

  get address(): string {
    return this.account.address
  }

  async refresh(): Promise<void> {
    this.current = this.newer(await this.findRoot(), this.current)
    this.refreshedAt = Date.now()
  }

  /** Resolves once every change so far is stored and checked against other devices' (see commit). */
  settled(): Promise<void> {
    return this.writing.then(() => undefined)
  }

  /** The card stored with the current root (after refresh). */
  get currentCard(): unknown {
    return this.card ?? this.current?.card ?? null
  }

  /** Store `card` with a new root now (the drive's first root, or a card change). */
  saveCard(card: unknown): Promise<void> {
    this.card = card
    const run = this.writing.then(() => this.commit({})).then((c) => c.checked)
    this.writing = run.catch(() => undefined)
    return run
  }

  /**
   * The later of the newest listed root and the one held. A root may be
   * listed a moment after it's stored, so an older listed one never wins;
   * one as new as ours but not ours is another device's change made at the
   * same time, and wins (commit then lays ours over it).
   */
  private newer(found: FoundRoot | null, held: FoundRoot | null): FoundRoot | null {
    if (!found) return held
    if (!held) return found
    return found.root.seq >= held.root.seq ? found : held
  }

  /** The newest root among the account's files, or null for a new drive. */
  private async findRoot(): Promise<FoundRoot | null> {
    let before: string | undefined
    let unread = 0
    for (;;) {
      const page = await this.relayer.list(this.account, { limit: 100, before })
      for (const f of page.files) {
        const hash = strip0x(f.dataHash)
        if (this.current?.hash === hash) return this.current
        if (this.notRoots.has(hash)) continue
        if (f.fileSize <= PREFIX_BYTES) {
          this.notRoots.add(hash)
          continue
        }
        const prefix = await headListed(this.relayer, hash, PREFIX_BYTES, this.account)
        if (!prefix) {
          unread++
          continue
        }
        if (cardLength(prefix) !== null) {
          const found = await this.readRoot(hash, f.fileSize)
          if (found === undefined) {
            unread++
            continue
          }
          if (found) return { ...found, hash }
        }
        this.notRoots.add(hash)
      }
      if (!page.next || page.files.length === 0) {
        // none found, with files unread: not "a new drive" (a change on it would hide the real one)
        if (unread > 0) throw new AccountUnreadable(unread)
        return null
      }
      before = page.next
    }
  }

  /**
   * A root and its card, or null when it is another drive's: an account
   * (a person's, at the account service) may hold more than one drive's
   * files, each found by the storage key its card names.
   */
  private async readRoot(hash: string, size: number): Promise<{ root: Root; card: unknown } | null | undefined> {
    // undefined: deleted since it was listed (an older root, retired by a newer change), or not readable now
    const got = await this.relayer.download(hash, { signer: this.account }, { size }).catch((e) => {
      if (isGone(e)) return null
      throw e
    })
    if (!got) return undefined
    const { blob } = got
    const bytes = new Uint8Array(await blob.arrayBuffer())
    const n = cardLength(bytes)!
    const card = parseCard(bytes.subarray(PREFIX_BYTES, PREFIX_BYTES + n))
    const named = (card as { account?: unknown } | null)?.account
    if (typeof named === 'string' && named !== this.account.address.toLowerCase()) return null
    // the magic is public, so anyone can find the root; only the drive key
    // reads it, and a wrong one fails loudly instead of showing an empty drive
    const root = this.decryptJson<Root>(bytes.subarray(PREFIX_BYTES + n))
    if (root?.v !== 1 || typeof root.listings !== 'object') {
      if (typeof named !== 'string') return null // no card: maybe another drive's
      throw new Error('Manifest decryption failed — wrong drive key for this account')
    }
    return { root, card }
  }

  /** JSON encrypted with the drive key, or null when it isn't (wrong key, or not ours). */
  private decryptJson<T>(stored: Uint8Array): T | null {
    const { data, decrypted } = decryptDownloaded(stored, { symmetricKey: this.masterKey })
    if (!decrypted) return null
    try {
      return JSON.parse(new TextDecoder().decode(data)) as T
    } catch {
      return null
    }
  }

  async readManifest(key: string): Promise<string | null> {
    for (let attempt = 0; ; attempt++) {
      const ref = this.current?.root.listings[key]
      if (!ref) return null
      const cached = this.texts.get(ref.h)
      if (cached !== undefined) return cached
      try {
        const { blob } = await this.relayer.download(ref.h, { signer: this.account }, { size: ref.n })
        const value = this.decryptJson<unknown>(new Uint8Array(await blob.arrayBuffer()))
        if (value === null) throw new Error('Manifest decryption failed — wrong drive key for this account')
        const text = JSON.stringify(value)
        this.texts.set(ref.h, text)
        return text
      } catch (err) {
        // gone: another device replaced it two changes ago; read its latest root
        if (!(err instanceof RelayerError && (err.status === 404 || err.status === 410)) || attempt > 0) throw err
        await this.refresh()
      }
    }
  }

  /** Encrypt and upload one listing; its ref. */
  private async storeListing(w: ManifestWrite, onNamed?: (ref: ListingRef) => void): Promise<ListingRef> {
    const text = JSON.stringify(w.value)
    const src = new EncryptedSource(new Blob([text]), { type: 'aes256', key: this.masterKey })
    const r = await this.relayer.upload(this.account, src, {
      onHashed: (h) => {
        this.journal.add([strip0x(h)])
        onNamed?.({ h, n: src.size })
      },
    })
    this.texts.set(r.dataHash, text)
    this.notRoots.add(strip0x(r.dataHash))
    return { h: r.dataHash, n: src.size }
  }

  /** Upload listings a few at a time; per listing, its ref or its error. `onNamed` gets each ref as soon as it's hashed. */
  private async storeListings(ws: ManifestWrite[], onNamed?: (i: number, ref: ListingRef) => void): Promise<({ ok: true; ref: ListingRef } | { ok: false; error: string })[]> {
    const out: ({ ok: true; ref: ListingRef } | { ok: false; error: string })[] = new Array(ws.length)
    let next = 0
    const worker = async () => {
      while (next < ws.length) {
        const i = next++
        try {
          out[i] = { ok: true, ref: await this.storeListing(ws[i], (ref) => onNamed?.(i, ref)) }
        } catch (err) {
          out[i] = { ok: false, error: (err as Error).message }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(LISTING_CONCURRENCY, ws.length) }, worker))
    return out
  }

  /**
   * One change: its listings, then a root naming them. All of `first` and
   * `then` are required (on V2 nothing shows until the root is stored, so
   * their order doesn't matter and a change is never half done); extras
   * join the root only if they stored. Resolves once the root is stored;
   * the check against other devices' changes goes on after (the next
   * change waits for it).
   */
  writeManifests(first: ManifestWrite[], then: ManifestWrite[], extras: ManifestWrite[], _partial: string): Promise<void> {
    const run = this.writing.then(() => this.change([...first, ...then], extras))
    this.writing = run.then((c) => c.checked).catch(() => undefined)
    return run.then(() => undefined)
  }

  private async change(required: ManifestWrite[], extras: ManifestWrite[]): Promise<Commit> {
    if (required.length === 0) return { checked: Promise.resolve() }
    const all = [...required, ...extras]
    const named: ListingRef[] = []
    let allNamed!: () => void
    const everyNamed = new Promise<void>((r) => (allNamed = r))
    const storing = this.storeListings(all, (i, ref) => {
      named[i] = ref
      if (Object.keys(named).length === all.length) allNamed()
    })
    // The root names listings by hash, known before they're stored: it
    // begins alongside them (the relayer's balance check, ~0.3 s) and is
    // sent only once every one is stored. A listing that fails before it's
    // hashed is never named: storing then ends first.
    if (await Promise.race([everyNamed.then(() => true), storing.then(() => false)])) {
      const listed = storing.then((stored) => {
        if (!stored.every((r) => r.ok)) throw new NotAllListed()
      })
      listed.catch(() => undefined)
      try {
        return await this.commit(Object.fromEntries(all.map((w, i) => [w.key, named[i]])), listed)
      } catch (err) {
        if (!(err instanceof NotAllListed)) throw err
        // some listing didn't store: its root was never sent; below, as without one
      }
    }
    const stored = await storing
    const failed = stored.slice(0, required.length).find((r) => !r.ok)
    if (failed && !failed.ok) throw new Error(`nothing was changed: a listing could not be stored (${failed.error})`)
    const refs: Record<string, ListingRef> = {}
    ;[...required, ...extras].forEach((w, i) => {
      const r = stored[i]
      if (r.ok) refs[w.key] = r.ref
    })
    return this.commit(refs)
  }

  /**
   * Store a root naming `refs` over the latest root's listings (the one
   * refresh just read, else read again). `checked` then looks again: if
   * another device stored a root at the same time, ours may not be the one
   * readers find, so it lays `refs` over theirs and stores again.
   */
  private async commit(refs: Record<string, ListingRef>, after?: Promise<unknown>): Promise<Commit> {
    const base = Date.now() - this.refreshedAt < FRESH_MS ? this.current : this.newer(await this.findRoot(), this.current)
    const ours = await this.storeRoot(base, refs, null, after)
    return { checked: this.check(refs, ours) }
  }

  /**
   * commit's look again; a failure is only logged (the next refresh shows
   * the drive as stored). Ours is kept when the newest root names our
   * listings, or was built on our root: a later change made on top of ours
   * saw it, and its version of a listing we both changed is the newer one
   * (laying ours again would undo it). Only a root that never saw ours (a
   * change made at the same time, on the same root as ours) gets ours laid
   * over it.
   */
  private async check(refs: Record<string, ListingRef>, ours: FoundRoot): Promise<void> {
    try {
      // every root of ours in this change: a later change may be on any of them
      const mine = new Set([ours.hash])
      for (let round = 1; ; round++) {
        await sleep(VERIFY_AFTER_MS)
        const base = this.newer(await this.findRoot(), this.current)
        if (base === null) return
        const named = Object.entries(refs).every(([key, ref]) => base.root.listings[key]?.h === ref.h)
        const onOurs = (base.root.lineage ?? base.root.retired.slice(0, 1)).some((h) => mine.has(h))
        if (named || onOurs || round > MERGE_ROUNDS) return
        refs = await this.renewRetired(refs, base)
        ours = await this.storeRoot(base, refs, ours)
        mine.add(ours.hash)
      }
    } catch (err) {
      console.warn(`[drive] could not check the change against other devices': ${(err as Error).message}`)
    }
  }

  /**
   * Our listings, laid again over another device's root: one that root
   * retired (its change replaced the same listing) is deleted by whoever
   * next stores over that root, so naming it again would leave the drive
   * pointing at nothing. It is stored again (a new hash: a new nonce).
   */
  private async renewRetired(refs: Record<string, ListingRef>, base: FoundRoot | null): Promise<Record<string, ListingRef>> {
    const retired = new Set(base?.root.retired ?? [])
    const renewed = { ...refs }
    for (const [key, ref] of Object.entries(refs)) {
      const text = this.texts.get(ref.h)
      if (retired.has(ref.h) && text !== undefined) renewed[key] = await this.storeListing({ key, value: JSON.parse(text) })
    }
    return renewed
  }

  /** `after`: the root's bytes are sent once it resolves (see change). */
  private async storeRoot(base: FoundRoot | null, refs: Record<string, ListingRef>, replacing: FoundRoot | null, after?: Promise<unknown>): Promise<FoundRoot> {
    const retired = Object.entries(refs)
      .map(([key, ref]) => base?.root.listings[key]?.h !== ref.h && base?.root.listings[key]?.h)
      .filter((h): h is string => typeof h === 'string')
    // a root of ours that lost to another device's is obsolete too
    if (replacing && replacing.hash !== base?.hash) retired.unshift(replacing.hash)
    if (base) retired.unshift(base.hash)
    const root: Root = {
      v: 1,
      seq: (base?.root.seq ?? 0) + 1,
      at: Date.now(),
      listings: { ...base?.root.listings, ...refs },
      retired,
      lineage: base ? [base.hash, ...(base.root.lineage ?? [])].slice(0, LINEAGE) : [],
    }
    const card = this.card ?? base?.card ?? null
    const cardBytes = card === null ? new Uint8Array(0) : new TextEncoder().encode(JSON.stringify(card))
    const prefix = new Uint8Array(PREFIX_BYTES + cardBytes.length)
    prefix.set(ROOT_MAGIC)
    new DataView(prefix.buffer).setUint32(ROOT_MAGIC.length, cardBytes.length)
    prefix.set(cardBytes, PREFIX_BYTES)
    const src = new EncryptedSource(new Blob([JSON.stringify(root)]), { type: 'aes256', key: this.masterKey })
    const file: ByteSource = {
      size: prefix.length + src.size,
      slice: async (from, to) => {
        const out = new Uint8Array(to - from)
        const pl = prefix.length
        if (from < pl) out.set(prefix.subarray(from, Math.min(to, pl)))
        if (to > pl) out.set(await src.slice(Math.max(from, pl) - pl, to - pl), Math.max(0, pl - from))
        return out
      },
    }
    const r = await this.relayer.upload(this.account, file, { after, onHashed: (h) => this.journal.add([strip0x(h)]) })
    this.current = { root, hash: r.dataHash, card }
    // what the replaced root retired is now two changes old: stop paying for it
    if (base) void this.deleteAll(base.root.retired)
    return this.current
  }

  /** Best effort, in the background: a file left behind only costs rent, and is journaled for the sweep. */
  private async deleteAll(hashes: string[]): Promise<void> {
    for (const h of hashes.map(strip0x)) {
      const gone = await this.relayer.delete(this.account, h).then(
        () => true,
        (err) => {
          if (err instanceof RelayerError && (err.status === 404 || err.status === 410)) return true
          console.warn(`[drive] could not delete ${h}: ${(err as Error).message}${err instanceof RelayerError ? ` (${err.reason})` : ''}`)
          return false
        }
      )
      if (gone) this.journal.remove([h])
      else this.journal.add([h])
    }
  }

  /**
   * Files, then (when every one stored) their records in the same change.
   * If some fail, the stored ones' records are left to the caller
   * (recordsStored false), as on V1.
   */
  async uploadFiles(files: FileUpload[], opts: UploadFilesOpts): Promise<UploadFilesResult> {
    const results: UploadFilesResult['files'] = new Array(files.length)
    let next = 0
    const worker = async () => {
      while (next < files.length) {
        const i = next++
        const f = files[i]
        opts.onItem?.(i, 'uploading')
        try {
          const plain = asBlob(f.data)
          const src: ByteSource = f.encryption ? new EncryptedSource(plain, f.encryption) : plain
          const r = await this.relayer.upload(this.account, src, {
            onProgress: (sent, total) => opts.onItemProgress?.(i, 'sending', total ? sent / total : 1),
            onHashed: (h) => this.journal.add([strip0x(h)]),
          })
          this.notRoots.add(strip0x(r.dataHash))
          if (src.size >= HOT_MIN_BYTES) void this.warm(strip0x(r.dataHash))
          results[i] = { ok: true, ref: { rootHashes: ['0x' + r.dataHash], txHashes: [] } }
          opts.onItem?.(i, 'done')
        } catch (err) {
          // the reason code too: the app tells a storage-balance shortfall (PAYER_SHORTFALL) from other failures
          const error = (err as Error).message + (err instanceof RelayerError && err.reason ? ` (${err.reason})` : '')
          results[i] = { ok: false, error }
          opts.onItem?.(i, 'error', error)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(this.opts.fileConcurrency ?? 2, files.length) }, worker))

    let recordsStored = false
    if (opts.finalize) {
      const none: StoredRef = { rootHashes: [], txHashes: [] }
      const { records, extras } = await opts.finalize(results.map((r) => (r.ok ? r.ref : none)))
      if (records.length > 0 && results.every((r) => r.ok)) {
        opts.onItem?.(files.length, 'uploading')
        try {
          await this.writeManifests(records, [], extras, '')
          recordsStored = true
        } catch (err) {
          console.warn(`[drive] records not stored with the files: ${(err as Error).message}`)
        }
      }
    }
    return { files: results, recordsStored }
  }

  fixRecords(_files: FileMeta[]): void {}

  /** A file of the drive's, read with its storage key: the account pays (D56). */
  download(meta: FileMeta, opts: DownloadOpts = {}): Promise<DownloadResult> {
    return downloadV2(this.relayer, meta.rootHashes, { signer: this.account }, opts)
  }

  /** Have a hot node cache a just-uploaded big file, in the background: a failure only means a slower first read. */
  private async warm(hash: string): Promise<void> {
    if (this.opts.hot === false) return
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.relayer.warm(this.account, hash)
      } catch (err) {
        const notYet = err instanceof RelayerError && err.status === 404
        if (!notYet || attempt >= WARM_RETRY_MS.length) return console.info(`[drive] not warmed: ${(err as Error).message}`)
        await sleep(WARM_RETRY_MS[attempt])
      }
    }
  }

  /** Delete the files' bytes: rent stops. In the background; a failure only costs rent (until sweep). */
  async discard(files: FileMeta[]): Promise<void> {
    void this.deleteAll(files.flatMap((f) => f.rootHashes.map(strip0x)))
  }

  version(): string | null {
    return this.current?.hash ?? null
  }

  listingKeys(): string[] {
    return Object.keys(this.current?.root.listings ?? {})
  }

  /**
   * Delete what this drive stored that nothing uses: journaled files (see
   * StoredJournal) its root doesn't name, older than `minAgeMs` (another
   * device's change may be about to name them). Nothing else in the account
   * is ever deleted: other drives' and apps' files are there too (D56).
   */
  async sweep(keep: Set<string>, minAgeMs: number): Promise<number> {
    const current = this.current
    if (!current) return 0
    const journaled = this.journal.entries()
    if (journaled.size === 0) return 0
    // named by the root: deleted when a change drops them (a failed delete is journaled again)
    const named = new Set([current.hash, ...Object.values(current.root.listings).map((l) => l.h)].map(strip0x))
    // retired: the next change deletes them
    const retired = new Set(current.root.retired.map(strip0x))
    const cutoff = Date.now() - minAgeMs
    const listed = new Set<string>()
    const leftovers: string[] = []
    let before: string | undefined
    for (;;) {
      const page = await this.relayer.list(this.account, { limit: 100, before })
      for (const f of page.files) {
        const h = strip0x(f.dataHash)
        if (!journaled.has(h)) continue
        listed.add(h)
        // availableAt: seconds on the relayer (milliseconds accepted too); unknown means keep
        const at = !f.availableAt ? Infinity : f.availableAt < 1e12 ? f.availableAt * 1000 : f.availableAt
        if (!named.has(h) && !retired.has(h) && !keep.has(h) && at < cutoff) leftovers.push(h)
      }
      if (!page.next || page.files.length === 0) break
      before = page.next
    }
    // no longer this sweep's: named or kept, or not stored (gone, or never finished) past the grace
    this.journal.remove([...journaled].filter(([h, t]) => named.has(h) || keep.has(h) || (!listed.has(h) && t < cutoff)).map(([h]) => h))
    await this.deleteAll(leftovers)
    return leftovers.length
  }
}

/**
 * A V2 file's bytes by its data hash (a record's rootHashes, or a share
 * link's), read with a key of its account or a link's grant (D56), then
 * decrypted.
 */
export async function downloadV2(
  relayer: RelayerClient,
  rootHashes: string[],
  /** a key of the file's account, or a share link's grant */
  access: ReadAccess,
  opts: DownloadOpts = {}
): Promise<DownloadResult> {
  if (rootHashes.length !== 1) throw new Error('not a V2 file record')
  const onProgress: Progress = (got, total) => opts.onProgress?.(`Downloading ${got} of ${total} bytes`, total > 0 ? Math.round((got / total) * 100) : undefined)
  const hash = strip0x(rootHashes[0])
  const { blob } = await relayer.download(hash, access, { onProgress })
  const stored = new Uint8Array(await blob.arrayBuffer())
  if (!opts.decryption) {
    opts.onPlainChunk?.(stored)
    return { data: opts.onPlainChunk ? new Uint8Array(0) : stored, decrypted: true }
  }
  if (opts.onPlainChunk && opts.decryption.symmetricKey) {
    // AES-256 (v1 header): decrypt and hand over a piece at a time
    const header = parseEncryptionHeader(stored)
    if (header.version !== 1) throw new Error('Streaming download supports AES-256 (v1) files only')
    const key = typeof opts.decryption.symmetricKey === 'string' ? hexToBytes(opts.decryption.symmetricKey) : opts.decryption.symmetricKey
    const body = stored.subarray(header.size())
    for (let at = 0; at < body.length; at += ENC_PIECE) {
      const piece = body.slice(at, at + ENC_PIECE)
      cryptAt(key, header.nonce, at, piece)
      opts.onPlainChunk(piece)
    }
    return { data: new Uint8Array(0), decrypted: true }
  }
  return decryptDownloaded(stored, opts.decryption)
}
