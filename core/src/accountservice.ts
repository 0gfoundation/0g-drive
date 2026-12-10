/**
 * The 0G account service (Storage v0.2.0): who owns and pays for files.
 *
 * Every request that stores, lists or pays is signed by a storage key
 * registered here, and the key's account owns the files and pays for them
 * (in USD; on the testnet 0G staff credit accounts). The drive's storage
 * key, derived from the drive master key (deriveStorageKey), is registered
 * once in the user's personal account, signed in by an emailed code; a new
 * device finds the drive through a session key, a short-lived key bound to
 * that sign-in. The service answers no CORS, so the page reaches it through
 * the drive's own relay (web/api/account.ts); Node calls it directly.
 * An account's owner adds funds by card here: the service opens 0G Pay's
 * Stripe checkout for the account, and Pay credits it once Stripe confirms
 * the payment, and reads the account's balance. The balance is also read
 * by a read-only key the drive registers once, signed in: it signs each
 * read (no session), and can read the account and nothing else. See
 * docs/decisions.md D48, D50, D53, D54.
 */
import { sha256 } from '@noble/hashes/sha256'

/** A refusal: `{"error": {"code", "message"}}` and its status. */
export class AccountServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'AccountServiceError'
  }
}

/** A sign-in's answer. */
export interface AccountSession {
  session: string
  /** unix seconds */
  expires_at: number
  user_id: string
  created: boolean
  email_bound: boolean
}

export interface ServiceAccount {
  id: string
  kind: 'personal' | 'org'
  name: string
  status: 'active' | 'closing' | 'closed'
  role: string
  /** the caller's principal in it */
  principal_id: string
}

export interface ServiceKey {
  id: string
  type: 'signed' | 'bearer'
  address?: string
  account_id: string
  principal_id: string
  kind: 'key' | 'session'
  purpose: 'product' | 'mgmt'
  name: string
  products?: string[]
  /** unix seconds; 0 is none */
  expires_at: number
}

/** A card top-up opened: Stripe's checkout (`cs_test_…` or `cs_live_…`) and its card page. */
export interface TopUp {
  id: string
  url: string
}

/**
 * An account's money for one product, as last read from 0G Pay (micro-USD,
 * unix seconds). `readAt` 0: not read yet (Pay slow or the account new),
 * so the amounts are no answer yet, not $0.
 */
export interface Balance {
  product: string
  spendable_micros: number
  debt_micros: number
  /** spendable, less what is owed but not charged yet: what the drive shows */
  live_micros: number
  /** what keeping the stored data costs a day */
  recurring_micros: number
  /** how long the live balance lasts at that cost; absent while nothing recurs and it is positive */
  runway_secs?: number
  read_at: number
}

/** What signs a key's registration (EIP-191): an ethers Wallet. */
export interface MessageSigner {
  address: string
  signMessage(message: string): Promise<string>
}

/** The name the drive's storage keys are registered under: how a sign-in sees that the account has a drive. */
export const DRIVE_KEY_NAME = '0GDrive'
/** The name of the drive's read-only key (D54). */
export const READ_KEY_NAME = '0GDrive balance'

export class AccountService {
  constructor(
    /** `https://…`, or the drive's relay path (`/_account`) in the page */
    readonly base: string,
    /** a session, or a management key (`mk-…`) */
    readonly token?: string,
    /** a signed management key, signing each request instead */
    readonly signer?: MessageSigner
  ) {}

  /** The same service, signed in with `token`. */
  with(token: string): AccountService {
    return new AccountService(this.base, token)
  }

  /** The same service, each request signed by `key` (a registered management key). */
  signedBy(key: MessageSigner): AccountService {
    return new AccountService(this.base, undefined, key)
  }

  async call<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
    const headers: Record<string, string> = { ...extra }
    const sent = body === undefined ? '' : JSON.stringify(body)
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (this.token) headers.authorization = `Bearer ${this.token}`
    if (this.signer) Object.assign(headers, await signRequest(this.signer, method, path, sent))
    const res = await fetch(this.base + path, { method, headers, body: body === undefined ? undefined : sent })
    const text = await res.text()
    let json: any = {}
    try {
      json = text ? JSON.parse(text) : {}
    } catch {
      json = { error: { code: 'malformed', message: text.slice(0, 200) || res.statusText } }
    }
    if (!res.ok) throw new AccountServiceError(res.status, json.error?.code ?? 'error', json.error?.message ?? `account service answered ${res.status}`)
    return json as T
  }

  /** Mail a sign-in code to `address`. */
  async emailStart(address: string): Promise<void> {
    await this.call('POST', '/v1/auth/email/start', { address })
  }

  /** Sign in with the mailed code (the first sign-in makes the user and their personal account). */
  emailVerify(address: string, code: string): Promise<AccountSession> {
    return this.call('POST', '/v1/auth/email/verify', { address, code })
  }

  /** The signed-in user's personal account. */
  async personalAccount(): Promise<ServiceAccount> {
    const { accounts } = await this.call<{ accounts: ServiceAccount[] }>('GET', '/v1/accounts')
    const personal = accounts.find((a) => a.kind === 'personal')
    if (!personal) throw new AccountServiceError(404, 'not_found', 'no personal account')
    return personal
  }

  /** Live keys of the account: the caller's own (all of them, for an owner). */
  async keys(account: string): Promise<ServiceKey[]> {
    return (await this.call<{ keys: ServiceKey[] }>('GET', `/v1/accounts/${encodeURIComponent(account)}/keys`)).keys
  }

  /**
   * Register `key` as a long-lived storage key of `account` for `principal`:
   * the key signs the registration over a fresh nonce, so it never leaves
   * the caller. An address is registered once, ever (409 key_taken).
   */
  async registerStorageKey(key: MessageSigner, account: string, principal: string, name = DRIVE_KEY_NAME): Promise<ServiceKey> {
    const proof = await this.proof(key, account, principal)
    return this.call('POST', `/v1/accounts/${encodeURIComponent(account)}/keys`, {
      type: 'signed',
      purpose: 'product',
      principal_id: principal,
      name,
      products: ['storage'],
      expires_at: 0,
      ...proof,
    })
  }

  /**
   * Register `key` as a long-lived management key of `account` that reads
   * the account (its balance) and does nothing else. A session only; once
   * per address, ever (409 key_taken, live or revoked).
   */
  async registerReadKey(key: MessageSigner, account: string, principal: string, name = READ_KEY_NAME): Promise<ServiceKey> {
    const proof = await this.proof(key, account, principal)
    return this.call('POST', `/v1/accounts/${encodeURIComponent(account)}/keys`, {
      type: 'signed',
      purpose: 'mgmt',
      principal_id: principal,
      name,
      scopes: ['account:read'],
      expires_at: 0,
      ...proof,
    })
  }

  /** Register `key` as a session key of `account` (it lives at most `ttlSecs`, and never past the session). */
  async registerSessionKey(key: MessageSigner, account: string, principal: string, ttlSecs: number): Promise<ServiceKey> {
    const proof = await this.proof(key, account, principal)
    return this.call('POST', `/v1/accounts/${encodeURIComponent(account)}/session-keys`, { product: 'storage', ttl_secs: ttlSecs, ...proof })
  }

  /**
   * Open a card top-up of `amountMicros` (whole cents, $0.50 to $10,000) for
   * `account`: Stripe's card page, to send the person to. Paying it credits
   * the account; the page it returns to is the 0G console's. A session only
   * (an owner or billing manager). The same `idempotencyKey` again answers
   * the same checkout.
   */
  startTopUp(account: string, amountMicros: number, idempotencyKey: string): Promise<TopUp> {
    return this.call('POST', `/v1/accounts/${encodeURIComponent(account)}/topups`, { amount_micros: amountMicros }, { 'idempotency-key': idempotencyKey })
  }

  /** The account's balance for `product`, or null when Pay reports none for it (nothing used yet). */
  async balance(account: string, product = 'storage'): Promise<Balance | null> {
    const { balances } = await this.call<{ balances: Balance[] }>('GET', `/v1/accounts/${encodeURIComponent(account)}/balance`)
    return balances.find((b) => b.product === product) ?? null
  }

  /** Whether a top-up was paid, and what it credited (micro-USD). */
  topUp(account: string, id: string): Promise<{ paid: boolean; credited_micros: number }> {
    return this.call('GET', `/v1/accounts/${encodeURIComponent(account)}/topups/${encodeURIComponent(id)}`)
  }

  /** Revoke a key (a session, or a management key with keys:manage). */
  async revoke(keyId: string): Promise<void> {
    await this.call('DELETE', `/v1/keys/${encodeURIComponent(keyId)}`)
  }

  private async proof(key: MessageSigner, account: string, principal: string) {
    const { nonce } = await this.call<{ nonce: string }>('POST', '/v1/keys/nonce')
    return { address: key.address, nonce, signature: await key.signMessage(keyRegistrationMessage(account, principal, nonce)) }
  }
}

/** What a key signs to be registered (the account service's wording, byte for byte). */
export function keyRegistrationMessage(account: string, principal: string, nonce: string): string {
  return `0G account key\naccount: ${account}\nprincipal: ${principal}\nnonce: ${nonce}`
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

/**
 * A signed key's headers for one request: an EIP-191 signature over
 * `0g-account|METHOD|URI|TIMESTAMP|hex(sha256(body))`, URI the service's
 * path and query. Good once: the same request again needs another second.
 */
export async function signRequest(key: MessageSigner, method: string, uri: string, body = '', now = Date.now()) {
  const ts = String(Math.floor(now / 1000))
  const signed = `0g-account|${method}|${uri}|${ts}|${hex(sha256(new TextEncoder().encode(body)))}`
  return { 'x-0g-timestamp': ts, 'x-0g-signature': await key.signMessage(signed) }
}
