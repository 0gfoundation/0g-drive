// The drive's own V2 client (core/v2relayer.ts) against 0G's published
// Node.js SDK (@0glabs/0g-storage-v2-ts-sdk, a dev dependency), on the
// testnet: the same network constants, the same standing for one key, files
// either one stores read back by the other byte for byte under the same data
// hash, the same listing, read grants (share links) each one signs opening
// the file for the other, and each deleting the other's files. A protocol
// change the SDK follows and the drive doesn't fails here. One fresh storage
// key, registered in the test account (scripts/v2-account.mjs), used by
// both; the run's files are deleted and the key revoked at the end.
//   node scripts/test-v2-sdk.mjs
import { ethers } from 'ethers'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StorageClient, TESTNET, decodeGrant } from '@0glabs/0g-storage-v2-ts-sdk'
import { RelayerClient, StatementRefused, V2_TESTNET, hashBlob } from '../core/dist/index.js'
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
const MiB = 1 << 20
const random = (n) => {
  const b = new Uint8Array(n)
  for (let at = 0; at < n; at += 65536) crypto.getRandomValues(b.subarray(at, Math.min(at + 65536, n)))
  return b
}
const same = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0

// ── the network: what the SDK is configured with is what the drive signs under
check('the same testnet: relayer, account service, chain and StoragePayouts',
  V2_TESTNET.relayer === TESTNET.relayer &&
    V2_TESTNET.accountService === TESTNET.accountService &&
    V2_TESTNET.chainId === TESTNET.chainId &&
    V2_TESTNET.storagePayouts.toLowerCase() === TESTNET.storagePayouts.toLowerCase(),
  JSON.stringify({ relayer: TESTNET.relayer, accountService: TESTNET.accountService, chainId: TESTNET.chainId, storagePayouts: TESTNET.storagePayouts }))

/** A client signing uploads and deletes as the drive did before Storage v0.5.0 (no owner, no label). */
class OldStatements extends RelayerClient {
  async sign(signer, kind, value) {
    if (kind !== 'Upload' && kind !== 'Delete') return super.sign(signer, kind, value)
    const { owner, label, ...old } = value
    const fields = kind === 'Upload' ? ['dataHash:bytes32', 'fileSize:uint64', 'signedAt:uint64'] : ['dataHash:bytes32', 'signedAt:uint64']
    const types = { [kind]: fields.map((f) => ({ name: f.split(':')[0], type: f.split(':')[1] })) }
    const signedAt = this.now()
    const sig = await signer.signTypedData(this.domain(), types, { ...old, signedAt })
    const v = parseInt(sig.slice(130), 16) % 27
    return { signedAt, headers: { 'X-0G-Signature': sig.slice(0, 130) + v.toString(16).padStart(2, '0'), 'X-0G-Signed-At': String(signedAt) } }
  }
}

const key = ethers.Wallet.createRandom()
const { revoke } = await registerTestKey(key, '0gdrive-test-sdk')
const ours = new RelayerClient(V2_TESTNET)
const sdk = await StorageClient.connect({ userKey: key.privateKey, relayer: TESTNET.relayer })
const dir = await mkdtemp(join(tmpdir(), '0gdrive-sdk-'))
console.log(`Storage key: ${key.address}`)

/** the run's files, by who stored them: { name, bytes, dataHash } */
const bySdk = []
const byUs = []

try {
  // ── standing: one key, one account, one answer
  const [a, b] = await Promise.all([ours.standing(key), sdk.balance()])
  check('standing: the same account, principal, key and verdict',
    a.accountId === b.accountId && a.principalId === b.principalId && a.keyId === b.keyId && a.verdict === b.verdict,
    `${a.verdict}${a.reason ? ` (${a.reason})` : ''} / ${b.verdict}${b.reason ? ` (${b.reason})` : ''}`)
  if (a.verdict !== 'serve') throw new Error(`the test account is stopped (${a.reason}): have 0G fund it`)

  // ── the SDK stores, the drive reads: sizes around the 1 MiB chunk
  for (const [name, n] of [['tiny', 37], ['one chunk', MiB], ['2.5 chunks', 2.5 * MiB + 11]]) {
    const bytes = random(n)
    const mine = await hashBlob(new Blob([bytes]), MiB)
    bySdk.push({ name, bytes, dataHash: mine.dataHash }) // before the upload: cleanup deletes it whatever happens
    const up = await sdk.upload(bytes)
    const dataHash = up.dataHash.replace(/^0x/, '')
    check(`${name} (${n} B) stored by the SDK: the drive's data hash is the SDK's`, mine.dataHash === dataHash, dataHash)
    const { blob } = await ours.download(dataHash, { signer: key }, { size: n })
    check(`…and the drive downloads it whole`, same(new Uint8Array(await blob.arrayBuffer()), bytes))
  }

  // ── the drive stores, the SDK reads
  for (const [name, n] of [['empty', 0], ['3.3 MiB', Math.round(3.3 * MiB)]]) {
    const bytes = random(n)
    byUs.push({ name, bytes, dataHash: (await hashBlob(new Blob([bytes]), MiB)).dataHash })
    const up = await ours.upload(key, new Blob([bytes]))
    const path = join(dir, up.dataHash)
    await sdk.download(up.dataHash, path)
    check(`${name} stored by the drive: the SDK downloads it whole (and checks its data hash)`, same(await readFile(path), bytes), up.dataHash)
    const status = await sdk.fileStatus(up.dataHash).catch((e) => ({ status: `error: ${e.message}` }))
    check('…and the network has it available, its size as stored', status.status === 'AVAILABLE' && Number(status.size) === n, `${status.status} ${status.size ?? ''}`)
  }

  // ── statements signed as before v0.5.0: refused, and said to be this code's, not the key's
  const old = new OldStatements(V2_TESTNET)
  const oldUpload = await old.upload(key, new Blob([random(64)])).then(() => 'stored', (e) => e)
  check('an upload signed as before Storage v0.5.0 is refused as the app’s, not as an unregistered key',
    oldUpload instanceof StatementRefused, oldUpload.message ?? oldUpload)
  const oldDelete = await old.delete(key, bySdk[0].dataHash).then(() => 'deleted', (e) => e)
  check('…and a delete so signed too, the file kept', oldDelete instanceof StatementRefused, oldDelete.message ?? oldDelete)

  // ── read grants (share links): each one's opens the file for the other
  const shared = bySdk[0]
  const theirLink = await sdk.share(shared.dataHash, { expiresInSecs: 3600 })
  const viaTheirs = await ours.download(shared.dataHash, { grant: theirLink.grant }).then(async (r) => same(new Uint8Array(await r.blob.arrayBuffer()), shared.bytes), (e) => e.message)
  check('the SDK’s share link: the drive reads the file with its grant alone', viaTheirs === true, String(viaTheirs))
  const mine = await ours.signReadGrant(key, shared.dataHash, 3600)
  const parsed = decodeGrant(mine.grant)
  const signer = ethers.verifyTypedData(
    { name: '0G Storage', version: '1', chainId: TESTNET.chainId, verifyingContract: TESTNET.storagePayouts },
    { Read: [{ name: 'dataHash', type: 'bytes32' }, { name: 'signedAt', type: 'uint64' }, { name: 'expiresAt', type: 'uint64' }] },
    { dataHash: '0x' + shared.dataHash, signedAt: parsed.signedAt, expiresAt: parsed.expiresAt },
    ethers.hexlify(parsed.signature.slice(0, 64)) + (parsed.signature[64] + 27).toString(16)
  )
  check('the drive’s grant has the SDK’s form: a Read of this file for an hour, signed by the key',
    !parsed.object && ethers.hexlify(parsed.hash) === '0x' + shared.dataHash && parsed.expiresAt - parsed.signedAt === 3600n && signer === key.address,
    `${mine.grant.length} chars, signer ${signer}`)
  const anon = await StorageClient.connect({ relayer: TESTNET.relayer })
  const linkPath = join(dir, 'via-grant')
  const viaMine = await anon.download(shared.dataHash, linkPath, { grant: mine.grant }).then(async () => same(await readFile(linkPath), shared.bytes), (e) => e.message)
  await anon.close()
  check('…and the SDK, with no key, reads the file with it', viaMine === true, String(viaMine))

  // ── listing: the same files, the same order
  const all = [...bySdk, ...byUs].map((f) => f.dataHash)
  const [l1, l2] = await Promise.all([runFiles(ours, key), sdk.listFiles({ limit: 100 })])
  const theirs = l2.files.map((f) => f.dataHash.replace(/^0x/, ''))
  const ourList = l1.map((f) => f.dataHash)
  const run = (list) => list.filter((h) => all.includes(h))
  check('listing: both list every file of the run, newest first, in the same order',
    all.every((h) => ourList.includes(h)) && JSON.stringify(run(ourList)) === JSON.stringify(run(theirs)),
    `${run(ourList).length} of ${all.length}`)

  // ── delete: each deletes what the other stored
  for (const f of byUs) await sdk.delete(f.dataHash)
  for (const f of bySdk) await ours.delete(key, f.dataHash)
  const after = await Promise.all([runFiles(ours, key), sdk.listFiles({ limit: 100 })])
  const left = [...after[0].map((f) => f.dataHash), ...after[1].files.map((f) => f.dataHash.replace(/^0x/, ''))].filter((h) => all.includes(h))
  check('delete: the SDK deletes the drive\'s files and the drive the SDK\'s; neither lists them', left.length === 0, left.join(', '))
} catch (e) {
  check('run completed', false, e.message)
} finally {
  // whatever a failure left: this suite's files only (the test account holds other runs' too)
  for (const f of [...bySdk, ...byUs]) await ours.delete(key, f.dataHash).catch(() => undefined)
  await sdk.close()
  await rm(dir, { recursive: true, force: true })
  await revoke()
}

console.log(`${passed}/${passed + failed} checks passed`)
console.log(failed ? `${failed} FAILED` : 'V2 SDK CONFORMANCE PASSED ✓')
process.exitCode = failed ? 1 : 0
