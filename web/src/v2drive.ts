// The drive on 0G Storage V2 (docs/decisions.md D18, D19, D48, D56): the
// relayer, the user's account at the 0G account service and the drive's
// storage key in it, the drive's card, setup, and share links, read with
// their grant. The app keeps no V1 drive code.
import {
  AccountService,
  AccountServiceError,
  RelayerClient,
  RelayerError,
  V2Backend,
  accountFiles,
  deleteAccountFiles,
  V2_TESTNET,
  UnstableSignatureError,
  deriveReadKey,
  deriveStorageKey,
  downloadV2,
  READ_KEY_SLOTS,
  findDriveByKey,
  findDriveIn,
  makeCard,
  signBinding,
  signForKeys,
  unlockCardByPassword,
  unlockCardBySignature,
  verifyCard,
  type AccountCard,
  type DownloadOpts,
  type ServiceAccount,
  type Balance,
  type Standing,
  type StoredJournal,
} from '@0gdrive/core'

export const V2 = V2_TESTNET
export const relayer = new RelayerClient(V2)
/** what records stored on V2 say they're on */
export const V2_RECORD_NETWORK = 'testnet:v2'
/** the account service, through the drive's relay (it answers no CORS: web/api/account.ts) */
const accountService = new AccountService('/_account')
/** how long a session key that finds the drive on a new device lives */
const FIND_KEY_TTL_S = 3600

/** Signed in to the 0G account service by an emailed code: the user's personal account. */
export interface StorageSignIn {
  email: string
  service: AccountService
  account: ServiceAccount
  /** a session key of the account, made when first needed: it lists the account's files */
  finder?: Promise<import('ethers').Wallet>
}

/** Mail a sign-in code. */
export function sendCode(email: string) {
  return accountService.emailStart(email.trim())
}

/** Sign in with the mailed code (the first sign-in makes the account). */
export async function signIn(email: string, code: string): Promise<StorageSignIn> {
  const { session } = await accountService.emailVerify(email.trim(), code.trim())
  const service = accountService.with(session)
  return { email: email.trim(), service, account: await service.personalAccount() }
}

/** The sign-in's session key (a throwaway key, registered once per sign-in). */
function finder(s: StorageSignIn) {
  s.finder ??= (async () => {
    const { Wallet } = await import('ethers')
    const key = Wallet.createRandom()
    await s.service.registerSessionKey(key, s.account.id, s.account.principal_id, FIND_KEY_TTL_S)
    return key as unknown as import('ethers').Wallet
  })()
  s.finder.catch(() => (s.finder = undefined))
  return s.finder
}

/**
 * What the account stores, and deleting all of it (D55): the way to stop
 * its cost without the drive's wallet. With the drive key (opened with the
 * password) by the drive's storage key; with the email alone by the
 * sign-in's session key, which can delete the account's files too.
 */
export function driveAccountFiles(masterKey: Uint8Array) {
  return accountFiles(relayer, deriveStorageKey(masterKey))
}
export function emptyDriveAccount(masterKey: Uint8Array, files: { dataHash: string }[], onProgress?: (done: number, total: number) => void) {
  return deleteAccountFiles(relayer, deriveStorageKey(masterKey), files, onProgress)
}
export async function signedInAccountFiles(s: StorageSignIn) {
  return accountFiles(relayer, await finder(s))
}
export async function emptySignedInAccount(s: StorageSignIn, files: { dataHash: string }[], onProgress?: (done: number, total: number) => void) {
  return deleteAccountFiles(relayer, await finder(s), files, onProgress)
}

/** The wallet's drive in the signed-in account: found, another wallet's, or null (none yet). */
export async function lookupDriveIn(s: StorageSignIn, address: string) {
  return findDriveIn(V2, relayer, await finder(s), address)
}

/** The signed-in account's standing (serve, or stop and why), before it holds a drive: read with the sign-in's session key. */
export async function accountStanding(s: StorageSignIn): Promise<Standing> {
  return relayer.standing(await finder(s))
}

/** A card top-up of `cents` for the signed-in account: Stripe's checkout id and card page (D50). */
export function startTopUp(s: StorageSignIn, cents: number) {
  return s.service.startTopUp(s.account.id, cents * 10_000, crypto.randomUUID())
}

/** Whether that top-up is paid. */
export async function topUpPaid(s: StorageSignIn, id: string): Promise<boolean> {
  return (await s.service.topUp(s.account.id, id)).paid
}

/** The account's storage balance, for its signed-in owner (D53); null: nothing stored or paid yet. */
export function accountBalance(s: StorageSignIn): Promise<Balance | null> {
  return s.service.balance(s.account.id)
}

const usd = (micros: number) => (micros / 1e6).toLocaleString('en-US', { style: 'currency', currency: 'USD' })

/** where this browser keeps which read-only key slot answered, per account (a hint: any device finds it) */
const readSlotKey = (account: string) => `0gdrive:read-key-slot:${account}`
function savedSlot(account: string): number {
  try {
    const n = Number(localStorage.getItem(readSlotKey(account)) ?? 0)
    return Number.isInteger(n) && n >= 0 && n < READ_KEY_SLOTS ? n : 0
  } catch {
    return 0
  }
}
function saveSlot(account: string, slot: number) {
  try {
    localStorage.setItem(readSlotKey(account), String(slot))
  } catch {
    // no storage here: the next read looks from slot 0
  }
}

/**
 * Register the drive's read-only key in the signed-in account (D54): it
 * reads the balance from then on, signed in or not. Once: a live one is
 * left as it is, and a slot whose key was revoked is passed over (an
 * address registers once, ever). The slot, or null when all are spent.
 */
export async function registerReadKey(s: StorageSignIn, masterKey: Uint8Array): Promise<number | null> {
  const live = new Set((await s.service.keys(s.account.id)).map((k) => k.address?.toLowerCase()))
  for (let slot = 0; slot < READ_KEY_SLOTS; slot++) {
    const key = deriveReadKey(masterKey, slot)
    try {
      if (!live.has(key.address.toLowerCase())) await s.service.registerReadKey(key, s.account.id, s.account.principal_id)
      saveSlot(s.account.id, slot)
      return slot
    } catch (err) {
      if (!(err instanceof AccountServiceError && err.code === 'key_taken')) throw err
    }
  }
  return null
}

/**
 * The account's storage balance, read by the drive's read-only key (D54):
 * null when nothing is stored or paid yet, undefined when the drive has no
 * live key (never registered, or revoked: a sign-in registers one).
 */
export async function balanceByKey(masterKey: Uint8Array, account: string): Promise<Balance | null | undefined> {
  const first = savedSlot(account)
  for (let i = 0; i < READ_KEY_SLOTS; i++) {
    const slot = (first + i) % READ_KEY_SLOTS
    try {
      const b = await accountService.signedBy(deriveReadKey(masterKey, slot)).balance(account)
      if (slot !== first) saveSlot(account, slot)
      return b
    } catch (err) {
      // an unknown or revoked key; another refusal is no answer about the key
      if (!(err instanceof AccountServiceError && err.status === 401 && err.code !== 'signature_reused')) throw err
    }
  }
  return undefined
}

/** How long, in words: "about 3 weeks". */
function lasts(secs: number): string {
  const days = secs / 86400
  if (days < 1) return 'less than a day'
  if (days < 14) return `about ${Math.round(days)} day${Math.round(days) === 1 ? '' : 's'}`
  if (days < 60) return `about ${Math.round(days / 7)} weeks`
  if (days < 730) return `about ${Math.round(days / 30)} months`
  return `about ${Math.round(days / 365)} years`
}

/** a balance that lasts less than this is low: the sidebar says so */
const LOW_RUNWAY_S = 7 * 86400

/**
 * A balance in words, or null while Pay hasn't been read (not $0: ask
 * again). `low`: owing, empty, or lasting less than a week.
 */
export function balanceWords(b: Balance | null): { amount: string; detail: string | null; low: boolean } | null {
  if (!b) return { amount: usd(0), detail: null, low: false }
  if (!b.read_at) return null
  const owes = b.debt_micros > 0 ? `owes ${usd(b.debt_micros)}` : null
  const runway = b.runway_secs !== undefined && b.live_micros > 0 ? `lasts ${lasts(b.runway_secs)} at today’s use` : null
  const low = b.debt_micros > 0 || (b.recurring_micros > 0 && (b.live_micros <= 0 || (b.runway_secs ?? Infinity) < LOW_RUNWAY_S))
  return { amount: usd(b.live_micros), detail: [owes, runway].filter(Boolean).join(' · ') || null, low }
}

/** The wallet's drive from the drive key on this device, or null (none yet: setup unfinished). */
export function lookupDriveByKey(address: string, masterKey: Uint8Array) {
  return findDriveByKey(V2, relayer, address, masterKey)
}

/**
 * The wallet's drive in the account of the drive key on this device,
 * whichever key it is (or `other`: another wallet's, or null: none). A
 * key whose own drive isn't there may be left from an earlier setup: if
 * the account has the wallet's drive, that one is to be restored, never
 * a second made beside it (D56).
 */
export function lookupDriveInAccountOf(address: string, masterKey: Uint8Array) {
  return findDriveIn(V2, relayer, deriveStorageKey(masterKey), address)
}

/**
 * Register the drive's storage key (from the drive key) in the signed-in
 * account: what it stores is the account's, and the account pays. Once,
 * ever: a key registered already (an interrupted setup) is left as it is.
 */
export async function registerDriveKey(s: StorageSignIn, masterKey: Uint8Array): Promise<void> {
  try {
    await s.service.registerStorageKey(deriveStorageKey(masterKey), s.account.id, s.account.principal_id)
  } catch (err) {
    if (!(err instanceof AccountServiceError && err.code === 'key_taken')) throw err
  }
}

/** The drive key's standing (serve, or stop and why), or null when it isn't registered yet. */
export async function standingOf(masterKey: Uint8Array): Promise<Standing | null> {
  try {
    return await relayer.standing(deriveStorageKey(masterKey))
  } catch (err) {
    if (err instanceof RelayerError && err.status === 401) return null
    throw err
  }
}

/** The relayer refused because the drive's storage key isn't registered (setup unfinished on this account). */
export function isUnregistered(err: unknown): boolean {
  return err instanceof RelayerError && err.status === 401 && /key_unknown|key_revoked/.test(err.accountReason ?? err.reason ?? '')
}

/** Does this drive key belong to that drive? */
export function keyMatches(masterKey: Uint8Array, card: AccountCard): boolean {
  return deriveStorageKey(masterKey).address.toLowerCase() === card.account
}

export function backendFor(masterKey: Uint8Array, card?: AccountCard | null) {
  const key = deriveStorageKey(masterKey)
  return new V2Backend(relayer, key, masterKey, { journal: storedJournal(key.address), ...(card ? { card } : {}) })
}

/**
 * What this drive stored from this device and may still have to delete
 * (StoredJournal, D56), kept in this browser. Blocked storage: this
 * session's alone, and the sweep then deletes less, never more.
 */
function storedJournal(storageKey: string): StoredJournal {
  const at = `0gdrive:stored:${storageKey.toLowerCase()}`
  let mem = new Map<string, number>()
  const read = (): Map<string, number> => {
    try {
      const raw = localStorage.getItem(at)
      if (raw) mem = new Map(Object.entries(JSON.parse(raw) as Record<string, number>))
    } catch {
      // storage blocked or the entry damaged: what this session saw
    }
    return mem
  }
  const write = (m: Map<string, number>) => {
    mem = m
    try {
      localStorage.setItem(at, JSON.stringify(Object.fromEntries(m)))
    } catch {
      // as above
    }
  }
  return {
    entries: () => new Map(read()),
    add: (hs) => {
      const m = read()
      const n = m.size
      for (const h of hs) if (!m.has(h)) m.set(h, Date.now())
      if (m.size !== n) write(m)
    },
    remove: (hs) => {
      const m = read()
      if (hs.filter((h) => m.delete(h)).length) write(m)
    },
  }
}

type Signer = Parameters<typeof signBinding>[0] & Parameters<typeof signForKeys>[0]

/** The drive's first root, carrying its card; a refusal in words (not funded, …). */
async function saveFirstRoot(masterKey: Uint8Array, card: AccountCard) {
  try {
    await backendFor(masterKey, card).saveCard(card)
  } catch (err) {
    throw new Error(storageRefusal(err) ?? (err as Error).message)
  }
}

/**
 * Set up a drive for this key, its storage key registered already
 * (registerDriveKey): the recovery signature (twice: the wallet must sign
 * it the same way), the signature linking the wallet to the storage key,
 * then the first root, carrying the card.
 */
export async function setupDrive(
  signer: Signer,
  address: string,
  masterKey: Uint8Array,
  onStep: (step: string) => void
): Promise<AccountCard> {
  const account = deriveStorageKey(masterKey).address
  onStep('Waiting for signature (1 of 3)…')
  const { recoveryKey, shareKey } = await signForKeys(signer, address, true)
  onStep('Waiting for signature (3 of 3)…')
  const binding = await signBinding(signer, address, account)
  onStep('Saving your drive…')
  const card = await makeCard({ wallet: address, account, binding, masterKey, recoveryKey, shareKey: shareKey.pubKey })
  await saveFirstRoot(masterKey, card)
  return card
}

/**
 * Set up a drive whose key is recoverable only by password (and key file):
 * for wallets whose signatures change from one signing to the next, which
 * can't hold a signature-locked key. One signature (the link from the
 * wallet to the storage key, checked the way finding the drive checks it:
 * a smart account not yet deployed is refused here, before the first
 * root), then the first root. No share key.
 */
export async function setupDriveWithPassword(
  signer: Signer,
  address: string,
  masterKey: Uint8Array,
  password: string,
  onStep: (step: string) => void
): Promise<AccountCard> {
  const account = deriveStorageKey(masterKey).address
  onStep('Waiting for signature…')
  const binding = await signBinding(signer, address, account)
  const draft = { v: 1, wallet: address.toLowerCase(), account: account.toLowerCase(), binding }
  if (!(await verifyCard(V2, draft, address, account))) {
    throw new Error(
      'Your wallet’s signature can’t be checked on 0G (a smart account that isn’t deployed yet can’t sign for it), ' +
        'so this wallet couldn’t find its drive again. Your drive was not created. Make one transaction from this wallet first, or use a different wallet.'
    )
  }
  onStep('Saving your drive…')
  const card = await makeCard({ wallet: address, account, binding, masterKey, password })
  await saveFirstRoot(masterKey, card)
  return card
}

/** The drive key from the card with the wallet's recovery signature. */
export async function restoreBySignature(signer: Signer, address: string, card: AccountCard): Promise<Uint8Array> {
  const { recoveryKey } = await signForKeys(signer, address)
  return unlockCardBySignature(card, recoveryKey)
}

/** The drive key from the card with its password: as typed, then trimmed (passwords used to be set untrimmed). */
export async function restoreByPassword(card: AccountCard, password: string): Promise<Uint8Array> {
  if (!card.wrappedUnderPassword) throw new Error('This drive has no recovery password — it can only be restored with its wallet or key file.')
  for (const pw of new Set([password, password.trim()])) {
    try {
      return await unlockCardByPassword(card, pw)
    } catch {
      // try the next form
    }
  }
  throw new Error('Wrong recovery password.')
}

/** A new card with a new password (the signature recovery and the binding kept: no prompt). */
export async function withPassword(card: AccountCard, masterKey: Uint8Array, password: string): Promise<AccountCard> {
  return makeCard({ wallet: card.wallet, account: card.account, binding: card.binding, masterKey, password, previous: card })
}

/** A shared file's bytes, read with its link's grant: the account that shared it pays (D56). */
export function readShared(rootHashes: string[], grant: string, opts?: DownloadOpts) {
  return downloadV2(relayer, rootHashes, { grant }, opts)
}

/** How long a share link may last, in days: 0G's read grants live 7 days at most. */
export const SHARE_DAYS = [1, 3, 7] as const

/** A read grant for one of the drive's files, signed by its storage key: no prompt (D56). */
export function shareGrant(masterKey: Uint8Array, rootHashes: string[], days: number) {
  if (rootHashes.length !== 1) throw new Error('not a V2 file record')
  return relayer.signReadGrant(deriveStorageKey(masterKey), rootHashes[0].replace(/^0x/i, '').toLowerCase(), days * 86400)
}

/** The account refused for money (not funded, its 7 days of runway, a budget): status 402. */
export function isShortfall(err: unknown): boolean {
  return err instanceof RelayerError && err.status === 402
}

/**
 * A refusal of the user's 0G Storage account in words (core's RelayerError
 * with reason ACCOUNT), or null when it is something else.
 */
export function storageRefusal(err: unknown): string | null {
  if (!(err instanceof RelayerError) || !err.accountReason) return null
  switch (err.accountReason) {
    case 'no_funds':
    case 'runway':
      return 'Your 0G Storage account has no funds for this yet. Add funds by card (Storage, in the sidebar), or on the testnet send 0G your account id to fund it.'
    case 'email_required':
      return 'Your 0G Storage account needs an email login before it can store files.'
    case 'key_unknown':
    case 'key_revoked':
      return 'This drive’s storage key isn’t registered with your 0G Storage account. Sign in with your email to register it.'
    case 'account_budget':
    case 'principal_budget':
    case 'key_budget':
      return 'Your 0G Storage account’s budget is spent for now.'
    case 'limit_stored_bytes':
      return 'Your 0G Storage account is at its storage limit.'
    default:
      return `0G Storage refused this (${err.accountReason}).`
  }
}

/**
 * A stopped standing in words, for the banner over the drive (D51): what
 * stopped it, what that means for the drive, and whether adding funds is
 * the way back.
 */
export function stoppedWords(standing: Standing): { title: string; detail: string; fundable: boolean } {
  // resets_at: seconds on the account service (milliseconds accepted too)
  const at = standing.resetsAt ? (standing.resetsAt < 1e12 ? standing.resetsAt * 1000 : standing.resetsAt) : 0
  const until = at ? ` until ${new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : ''
  switch (standing.reason) {
    case 'no_funds':
    case 'runway':
      return { title: 'Your 0G Storage account has run out of funds.', detail: 'New uploads are paused until you add funds.', fundable: true }
    case 'account_budget':
    case 'principal_budget':
    case 'key_budget':
      return { title: `Your 0G Storage account’s budget is spent${until}.`, detail: 'New uploads are paused until it resets, or the account’s owner raises it.', fundable: false }
    case 'sponsor_cap':
    case 'sponsor_ending':
      return { title: 'Your 0G Storage account’s sponsor no longer covers it.', detail: 'New uploads are paused until you add funds.', fundable: true }
    case 'pay_conflict':
      return { title: 'Your 0G Storage account’s payments need a look from 0G.', detail: 'New uploads are paused. Send 0G your account id (Storage, in the sidebar).', fundable: false }
    case 'closed':
      return { title: 'Your 0G Storage account is closed.', detail: 'It can’t store files anymore.', fundable: false }
    default:
      return { title: `Your 0G Storage account can’t store files now (${standing.reason ?? 'stopped'}).`, detail: 'New uploads are paused.', fundable: true }
  }
}

export { UnstableSignatureError }
