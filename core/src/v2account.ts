import { ethers } from 'ethers'
import { RelayerError, deriveStorageKey, type RelayerClient, type StatementSigner, type V2Network } from './v2relayer.js'
import { readAccountCard } from './v2backend.js'
import { derivePasswordKey, gcmUnwrap, gcmWrap } from './recovery.js'
import { bytesToHex, hexToBytes } from './keystore.js'

/**
 * A wallet's drive on V2, found from the wallet's address alone.
 *
 * The drive's storage key is derived from the drive master key
 * (deriveStorageKey), so it can't be computed from the wallet. It is a key
 * of the user's account at the 0G account service (accountservice.ts), and
 * each of the drive's roots carries this card, signed by the wallet,
 * saying the key's files are its drive. `account` below is that key's
 * address (named so since D19). The card also holds what the V1 backup
 * manifest held: the master key wrapped under the recovery signature
 * and/or a password, and the sharing public key. See D19.
 */
export interface AccountCard {
  v: 1
  /** lowercase */
  wallet: string
  /** lowercase */
  account: string
  /** the wallet's signature of bindingMessage(wallet, account) */
  binding: string
  /** sharing public key (sharekey.ts) */
  shareKey?: string
  /** M wrapped under S (recovery.ts), hex */
  wrappedUnderSignature?: string
  /** M wrapped under P, hex, with its PBKDF2 salt */
  wrappedUnderPassword?: string
  passwordSalt?: string
  updatedAt: number
}

/** Byte-identical forever for a given pair: cards signed with it are verified against it. */
export function bindingMessage(wallet: string, account: string): string {
  return (
    '0GDrive: storage account v1.\n' +
    `Wallet: ${wallet.toLowerCase()}\n` +
    `Storage account: ${account.toLowerCase()}\n` +
    'This links your wallet to your drive’s storage account. It grants no permissions and sends nothing on-chain.'
  )
}

/** The wallet signs that `account` is its drive (one prompt, at setup). */
export function signBinding(signer: { signMessage(message: string): Promise<string> }, wallet: string, account: string): Promise<string> {
  return signer.signMessage(bindingMessage(wallet, account))
}

/**
 * The card for a drive: the master key wrapped under the recovery key S
 * and/or a password. A password wrap in `previous` is kept unless a new
 * password is given.
 */
export async function makeCard(o: {
  wallet: string
  account: string
  binding: string
  masterKey: Uint8Array
  recoveryKey?: Uint8Array
  password?: string
  shareKey?: string
  previous?: AccountCard | null
}): Promise<AccountCard> {
  const card: AccountCard = {
    v: 1,
    wallet: o.wallet.toLowerCase(),
    account: o.account.toLowerCase(),
    binding: o.binding,
    updatedAt: Date.now(),
  }
  const shareKey = o.shareKey ?? o.previous?.shareKey
  if (shareKey) card.shareKey = shareKey
  if (o.recoveryKey) card.wrappedUnderSignature = await gcmWrap(o.recoveryKey, o.masterKey)
  else if (o.previous?.wrappedUnderSignature) card.wrappedUnderSignature = o.previous.wrappedUnderSignature
  if (o.password) {
    const salt = crypto.getRandomValues(new Uint8Array(16))
    card.wrappedUnderPassword = await gcmWrap(await derivePasswordKey(o.password, salt), o.masterKey)
    card.passwordSalt = bytesToHex(salt)
  } else if (o.previous?.wrappedUnderPassword && o.previous.passwordSalt) {
    card.wrappedUnderPassword = o.previous.wrappedUnderPassword
    card.passwordSalt = o.previous.passwordSalt
  }
  return card
}

const ERC1271_MAGIC = '0x1626ba7e'

/**
 * Is `card` the drive card of `wallet` for `account`: its binding signed
 * by the wallet (a plain signature, or ERC-1271 for a contract account)?
 */
export async function verifyCard(net: V2Network, card: unknown, wallet: string, account: string): Promise<boolean> {
  const c = card as AccountCard | null
  if (c?.v !== 1 || typeof c.binding !== 'string') return false
  if (c.wallet !== wallet.toLowerCase() || c.account !== account.toLowerCase()) return false
  const message = bindingMessage(wallet, account)
  try {
    if (ethers.verifyMessage(message, c.binding).toLowerCase() === c.wallet) return true
  } catch {
    // not a 65-byte ECDSA signature: maybe a contract account's
  }
  const provider = new ethers.JsonRpcProvider(net.rpc, net.chainId, { staticNetwork: true })
  if ((await provider.getCode(wallet)) === '0x') return false
  const contract = new ethers.Contract(wallet, ['function isValidSignature(bytes32, bytes) view returns (bytes4)'], provider)
  return (await contract.isValidSignature(ethers.hashMessage(message), c.binding).catch(() => '0x')) === ERC1271_MAGIC
}

/**
 * The drive `wallet` has in the signer's account (its card, checked), or
 * `other`: the account holds another wallet's drive and none of this
 * one's; or null: no drive. On a new device the signer is a session key
 * from an email sign-in (accountservice.ts); with the drive key here, the
 * drive's own storage key.
 */
export async function findDriveIn(
  net: V2Network,
  relayer: RelayerClient,
  signer: StatementSigner,
  wallet: string
): Promise<{ account: string; card: AccountCard } | { other: AccountCard } | null> {
  // the newest card the wallet signed (one it didn't is skipped: anything in the account can store a root)
  const mine = async (c: unknown) => {
    const card = c as AccountCard | null
    return card?.wallet === wallet.toLowerCase() && typeof card.account === 'string' && verifyCard(net, card, wallet, card.account)
  }
  const card = (await readAccountCard(relayer, signer, mine)) as AccountCard | null
  if (!card || typeof card.account !== 'string') return null
  if (card.wallet === wallet.toLowerCase()) return (await mine(card)) ? { account: card.account, card } : null
  return { other: card }
}

/**
 * The wallet's drive from a drive key this device holds: the key's own root
 * and card, or null. Its own, even when the account holds a newer drive of
 * the same wallet (one set up elsewhere with another key, D56).
 */
export async function findDriveByKey(
  net: V2Network,
  relayer: RelayerClient,
  wallet: string,
  masterKey: Uint8Array
): Promise<{ account: string; card: AccountCard } | null> {
  const key = deriveStorageKey(masterKey)
  const own = key.address.toLowerCase()
  let found: AccountCard | null = null
  await readAccountCard(relayer, key, async (c) => {
    const k = c as AccountCard | null
    if (k?.account !== own || !(await verifyCard(net, k, wallet, own))) return false
    found = k
    return true
  })
  return found ? { account: own, card: found } : null
}

/** The master key from a card, and a check that it is this card's drive. */
function checked(card: AccountCard, masterKey: Uint8Array): Uint8Array {
  if (deriveStorageKey(masterKey).address.toLowerCase() !== card.account) {
    throw new Error('the unlocked drive key is not this drive’s')
  }
  return masterKey
}

/** Unlock the drive key with the recovery key S (from the wallet's recovery signature). */
export async function unlockCardBySignature(card: AccountCard, recoveryKey: Uint8Array): Promise<Uint8Array> {
  if (!card.wrappedUnderSignature) throw new Error('this drive has no signature recovery')
  return checked(card, await gcmUnwrap(card.wrappedUnderSignature, recoveryKey))
}

/** Unlock the drive key with the recovery password. Throws on a wrong one. */
export async function unlockCardByPassword(card: AccountCard, password: string): Promise<Uint8Array> {
  if (!card.wrappedUnderPassword || !card.passwordSalt) throw new Error('this drive has no recovery password')
  const key = await derivePasswordKey(password, hexToBytes(card.passwordSalt))
  return checked(card, await gcmUnwrap(card.wrappedUnderPassword, key).catch(() => {
    throw new Error('wrong password')
  }))
}

/** how many deletes run at once when an account is emptied */
const EMPTY_PARALLEL = 4

/**
 * Every file the signer's account stores, by data hash: the whole listing,
 * read before anything is deleted (a delete reshapes its pages).
 */
export async function accountFiles(relayer: RelayerClient, signer: StatementSigner): Promise<{ dataHash: string; fileSize: number }[]> {
  const out = new Map<string, number>()
  let before: string | undefined
  for (;;) {
    const page = await relayer.list(signer, { limit: 100, before })
    for (const f of page.files) out.set(f.dataHash, f.fileSize)
    if (!page.next || page.files.length === 0) break
    before = page.next
  }
  return [...out].map(([dataHash, fileSize]) => ({ dataHash, fileSize }))
}

/**
 * Delete every file the signer's account stores (D55): what stops its cost
 * when the drive's wallet is lost. Any storage key of the account deletes
 * any of its files: the drive's own (opened with the password) or a sign-in's
 * session key (the email alone). A file already gone (the listing lags a
 * delete) counts as deleted. How many were deleted, and the hashes that
 * weren't.
 */
export async function deleteAccountFiles(
  relayer: RelayerClient,
  signer: StatementSigner,
  files: { dataHash: string }[],
  onProgress?: (done: number, total: number) => void
): Promise<{ deleted: number; failed: string[] }> {
  const queue = files.map((f) => f.dataHash)
  const failed: string[] = []
  let deleted = 0
  onProgress?.(0, files.length)
  const worker = async () => {
    for (let hash = queue.shift(); hash !== undefined; hash = queue.shift()) {
      try {
        await relayer.delete(signer, hash)
        deleted++
      } catch (e) {
        if (e instanceof RelayerError && e.status === 404) deleted++
        else failed.push(hash)
      }
      onProgress?.(deleted + failed.length, files.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(EMPTY_PARALLEL, queue.length) }, worker))
  return { deleted, failed }
}
