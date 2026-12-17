// A wallet's drive on V2, found in the user's 0G Storage account
// (core/v2account.ts): setup (the storage key registered in the account,
// the recovery and binding signatures, the first root with the card), a new
// device finding the drive with a key of the account (the app's session key
// from an email sign-in) and unlocking it by signature or password, another
// wallet told the account holds someone else's drive, a password change, an
// impostor card in the account, the drive found from its key alone, the
// card found under 510 newer files, a file still listed after its delete
// (the relayer serves it no more) skipped, an account whose files can't be
// read at all is an error and never "no drive", a second drive of the same
// wallet in the account doesn't hide the first from its own key, a shared
// file read with its link's grant alone (and not without it), and a purged
// file deleted. The run's files are deleted and its keys revoked
// at the end. Keys are registered in the test account (scripts/v2-account.mjs).
// Usage: npm run test:v2-account
import { ethers } from 'ethers'
import {
  DriveStore,
  V2Backend,
  RelayerClient,
  V2_TESTNET,
  deriveStorageKey,
  signForKeys,
  signBinding,
  bindingMessage,
  makeCard,
  findDriveIn,
  findDriveByKey,
  readAccountCard,
  AccountUnreadable,
  RelayerError,
  unlockCardBySignature,
  unlockCardByPassword,
  downloadV2,
} from '../core/dist/index.js'
import { registerTestKey, runFiles } from './lib/account.mjs'

const t0 = Date.now()
const stamp = () => `[${((Date.now() - t0) / 1000).toFixed(0)}s]`
let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) passed++
  else failed++
  console.log(`${stamp()} ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])

// the user's wallet only signs: no gas, no deposit
const user = ethers.Wallet.createRandom()
console.log(`Wallet: ${user.address}`)

const relayer = new RelayerClient(V2_TESTNET)
const revokes = []
/** any key of the account deletes any of its files: the first registered cleans up */
let anyKey = null
const register = async (key) => {
  revokes.push((await registerTestKey(key)).revoke)
  anyKey ??= key
}

try {
  // ── setup, as the app does it ──
  const masterKey = crypto.getRandomValues(new Uint8Array(32))
  const account = deriveStorageKey(masterKey)
  await register(account)
  const { recoveryKey, shareKey } = await signForKeys(user, user.address, true)
  const binding = await signBinding(user, user.address, account.address)
  const card = await makeCard({ wallet: user.address, account: account.address, binding, masterKey, recoveryKey, password: 'correct horse', shareKey: shareKey.pubKey })
  const backend = new V2Backend(new RelayerClient(V2_TESTNET), account, masterKey, { card })
  await backend.saveCard(card)
  check('setup: the key registered, the first root with the card', true, account.address)

  // ── a new device: the wallet, and a key of the account (the app's session key) ──
  const finder = ethers.Wallet.createRandom()
  await register(finder)
  const found = await findDriveIn(V2_TESTNET, new RelayerClient(V2_TESTNET), finder, user.address)
  check('found in the account (the signed card)', found?.account === account.address.toLowerCase(), found?.account)
  const again = await signForKeys(user, user.address)
  const bySig = await unlockCardBySignature(found.card, again.recoveryKey)
  check('unlocked by the recovery signature', same(bySig, masterKey))
  const byPw = await unlockCardByPassword(found.card, 'correct horse')
  check('unlocked by the password', same(byPw, masterKey))
  let wrong = ''
  await unlockCardByPassword(found.card, 'wrong horse').catch((e) => (wrong = e.message))
  check('a wrong password is refused', wrong === 'wrong password', wrong)

  // ── another wallet signed in to this account: told whose drive it holds ──
  const stranger = ethers.Wallet.createRandom()
  const strangers = await findDriveIn(V2_TESTNET, relayer, finder, stranger.address)
  check('another wallet: the account holds someone else’s drive', strangers !== null && 'other' in strangers, JSON.stringify(strangers && Object.keys(strangers)))

  // ── the drive works on the restored key, and keeps the card ──
  const restored = deriveStorageKey(bySig)
  const store = new DriveStore(new V2Backend(new RelayerClient(V2_TESTNET), restored, bySig))
  await store.loadDrive()
  await store.createFolder('Docs')
  const fileKey = crypto.getRandomValues(new Uint8Array(32))
  const bytes = new TextEncoder().encode('shared over V2')
  const up = await store.backend.uploadFiles([{ data: bytes, encryption: { type: 'aes256', key: fileKey } }], {
    finalize: async (refs) => ({
      records: await store.prepareFileRecords('Docs', [
        { id: 'f1', name: 'note.txt', size: bytes.length, mime: 'text/plain', uploadedAt: Date.now(), encryption: 'aes256', ...refs[0], network: 'testnet:v2' },
      ]),
      extras: [],
    }),
  })
  check('upload on the restored drive', up.recordsStored)
  const afterChanges = await findDriveIn(V2_TESTNET, new RelayerClient(V2_TESTNET), finder, user.address)
  check('the card rides along with later changes', afterChanges?.card.shareKey === shareKey.pubKey && afterChanges.card.binding === binding)

  // ── a file the listing still shows a moment after its delete (the relayer answers 404): skipped ──
  class LaggingList extends RelayerClient {
    async list(signer, opts) {
      const page = await super.list(signer, opts)
      if (opts?.before) return page
      // first, as the newest: a file of root size the relayer doesn't serve
      const gone = { dataHash: '0x' + ethers.hexlify(crypto.getRandomValues(new Uint8Array(32))).slice(2), fileSize: 829, availableAt: Math.floor(Date.now() / 1000) }
      return { ...page, files: [gone, ...page.files] }
    }
  }
  const viaLag = await findDriveIn(V2_TESTNET, new LaggingList(V2_TESTNET), finder, user.address).catch((e) => e)
  const lagStore = new DriveStore(new V2Backend(new LaggingList(V2_TESTNET), restored, bySig))
  const lagDrive = await lagStore.loadDrive().catch((e) => e)
  check('a listed file the relayer no longer serves is skipped: the card and the root are still found',
    viaLag?.account === account.address.toLowerCase() && Array.isArray(lagDrive?.paths) && lagDrive.paths.includes('Docs'),
    JSON.stringify({ card: viaLag?.account ?? viaLag?.message, paths: lagDrive?.paths ?? lagDrive?.message }))

  // ── every listed file unreadable at once (0G changing how files are read): an error, never "no drive" ──
  class Unreadable404 extends RelayerClient {
    async head() {
      throw new RelayerError(404, { code: 'NotFound', message: 'not found' })
    }
    async download() {
      throw new RelayerError(404, { code: 'NotFound', message: 'not found' })
    }
  }
  const blind = await findDriveIn(V2_TESTNET, new Unreadable404(V2_TESTNET), finder, user.address).then((r) => r, (e) => e)
  const blindDrive = await new DriveStore(new V2Backend(new Unreadable404(V2_TESTNET), restored, bySig)).loadDrive().then((d) => d, (e) => e)
  check('an account whose files can’t be read: an error, not "no drive" (nor an empty drive)',
    blind instanceof AccountUnreadable && blindDrive instanceof AccountUnreadable, `${blind?.message ?? JSON.stringify(blind)} | ${blindDrive?.message ?? 'a drive'}`)

  // ── a share link: the data hash, the file key and a read grant; nothing else ──
  const ref = up.files[0].ref
  const hash = ref.rootHashes[0].replace(/^0x/, '')
  const { grant, expiresAt } = await relayer.signReadGrant(restored, hash, 3600)
  const shared = await downloadV2(new RelayerClient(V2_TESTNET), ref.rootHashes, { grant }, { decryption: { symmetricKey: fileKey } })
  check('a shared file reads with its link’s grant, no account', new TextDecoder().decode(shared.data) === 'shared over V2' && Math.abs(expiresAt - Date.now() - 3600_000) < 120_000)
  const outsider = ethers.Wallet.createRandom()
  const noGrant = await downloadV2(new RelayerClient(V2_TESTNET), ref.rootHashes, { signer: outsider }).then(() => 'read', (e) => `${e.status ?? ''} ${e.message}`)
  const strangersGrant = (await relayer.signReadGrant(outsider, hash, 3600)).grant
  const forged = await downloadV2(new RelayerClient(V2_TESTNET), ref.rootHashes, { grant: strangersGrant }).then(() => 'read', (e) => `${e.status ?? ''} ${e.message}`)
  check('…and not without it: a key of no account, or a grant another key signed', noGrant !== 'read' && forged !== 'read', `${noGrant} | ${forged}`)

  const lookup = afterChanges
  // ── a password change keeps the signature recovery ──
  const card2 = await makeCard({ wallet: user.address, account: account.address, binding, masterKey, password: 'new horse', previous: lookup.card })
  await store.backend.saveCard(card2)
  const changed = await findDriveIn(V2_TESTNET, new RelayerClient(V2_TESTNET), finder, user.address)
  const pw2 = await unlockCardByPassword(changed.card, 'new horse')
  const sig2 = await unlockCardBySignature(changed.card, again.recoveryKey)
  check('password changed; signature recovery kept', same(pw2, masterKey) && same(sig2, masterKey))

  // ── an impostor: a newer root in the account, claiming to be the wallet's drive ──
  const attacker = ethers.Wallet.createRandom()
  const fakeKey = crypto.getRandomValues(new Uint8Array(32))
  const fakeAccount = deriveStorageKey(fakeKey)
  await register(fakeAccount)
  const fakeCard = {
    v: 1,
    wallet: user.address.toLowerCase(),
    account: fakeAccount.address.toLowerCase(),
    binding: await attacker.signMessage(bindingMessage(user.address, fakeAccount.address)),
    shareKey: '0x02' + 'ee'.repeat(32),
    updatedAt: Date.now(),
  }
  await new V2Backend(new RelayerClient(V2_TESTNET), fakeAccount, fakeKey, { card: fakeCard }).saveCard(fakeCard)
  const notFooled = await findDriveIn(V2_TESTNET, new RelayerClient(V2_TESTNET), finder, user.address)
  check('an impostor card is skipped (not signed by the wallet)', notFooled?.account === account.address.toLowerCase() && notFooled.card.shareKey === shareKey.pubKey, notFooled?.account)

  // ── from the key on a device, without a sign-in ──
  const byKey = await findDriveByKey(V2_TESTNET, relayer, user.address, masterKey)
  const byFakeKey = await findDriveByKey(V2_TESTNET, relayer, user.address, fakeKey)
  const byOtherWallet = await findDriveByKey(V2_TESTNET, relayer, attacker.address, masterKey)
  check('found from the drive key alone; not from a key whose card the wallet didn\'t sign, nor for another wallet',
    byKey?.account === account.address.toLowerCase() && byKey.card.binding === binding && byFakeKey === null && byOtherWallet === null)

  // ── a second drive of the same wallet in the account (set up on another device with another key), newer ──
  const masterKey2 = crypto.getRandomValues(new Uint8Array(32))
  const account2 = deriveStorageKey(masterKey2)
  await register(account2)
  const binding2 = await signBinding(user, user.address, account2.address)
  const card2nd = await makeCard({ wallet: user.address, account: account2.address, binding: binding2, masterKey: masterKey2, recoveryKey, shareKey: shareKey.pubKey })
  await new V2Backend(new RelayerClient(V2_TESTNET), account2, masterKey2, { card: card2nd }).saveCard(card2nd)
  const firstByKey = await findDriveByKey(V2_TESTNET, relayer, user.address, masterKey)
  const secondByKey = await findDriveByKey(V2_TESTNET, relayer, user.address, masterKey2)
  const inAccount = await findDriveIn(V2_TESTNET, relayer, deriveStorageKey(masterKey2), user.address)
  check('a newer second drive of the wallet doesn’t hide the first from its own key; each key finds its own',
    firstByKey?.account === account.address.toLowerCase() && secondByKey?.account === account2.address.toLowerCase(),
    `${firstByKey?.account} | ${secondByKey?.account}`)
  check('the account is seen to hold the wallet’s drive from any of its keys (setup then restores, never adds one)', inAccount && 'card' in inAccount && inAccount.card.wallet === user.address.toLowerCase())

  // ── purge: the file itself is deleted ──
  await store.removeFileRecord('Docs', 'f1')
  await store.purgeFromTrash('f1')
  await new Promise((r) => setTimeout(r, 8000))
  const listed = (await runFiles(relayer, account)).map((f) => f.dataHash.replace(/^0x/, ''))
  check('a purged file is deleted (rent stops)', !listed.includes(ref.rootHashes[0].slice(2)), `${listed.length} files left`)
  const drive = await store.loadDrive()
  check('and gone from the drive', (drive.trash?.files ?? []).length === 0 && (drive.folders.get('Docs')?.files ?? []).length === 0)

  // ── a root buried under files whose change never stored: the card is still found ──
  const BURY = 510
  let made = 0
  // the relayer takes at most 5 upload begins a second from one address: start 4 a second
  let nextStart = Date.now()
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (made < BURY) {
      const i = made++
      const wait = nextStart - Date.now()
      nextStart = Math.max(nextStart, Date.now()) + 250
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      await relayer.upload(account, new Blob([`orphan ${i} ${Math.random()}`]))
    }
  }))
  const listedNow = (await relayer.list(account, { limit: 100 })).files
  const t0b = Date.now()
  const buried = await readAccountCard(relayer, account, (c) => c?.account === account.address.toLowerCase())
  check(`the card is found under ${BURY} newer files (no limit)`, buried?.binding === binding && listedNow.length === 100,
    `${((Date.now() - t0b) / 1000).toFixed(1)} s`)
} catch (err) {
  failed++
  console.log(`${stamp()} ERROR ${err.stack ?? err}`)
} finally {
  const files = anyKey ? await runFiles(relayer, anyKey) : []
  for (let i = 0; i < files.length; i += 8) await Promise.all(files.slice(i, i + 8).map((f) => relayer.delete(anyKey, f.dataHash).catch(() => undefined)))
  console.log(`${stamp()} deleted the run's ${files.length} files`)
  for (const revoke of revokes) await revoke()
}

console.log(`\n${passed}/${passed + failed} checks passed`)
console.log(failed ? 'V2 ACCOUNT TEST FAILED' : 'V2 ACCOUNT TEST PASSED ✓')
process.exit(failed ? 1 : 0)
