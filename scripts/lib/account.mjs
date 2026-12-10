// The test account at the 0G account service (scripts/v2-account.mjs makes
// it): each run registers its storage keys there with the management key in
// .env, and revokes them when done.
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AccountService, RelayerClient, V2_TESTNET } from '../../core/dist/index.js'

const envPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '.env')

/** The test account from .env (or the environment, in CI): its id, principal and management key. */
export function testAccount() {
  let env = ''
  try {
    env = readFileSync(envPath, 'utf8')
  } catch {
    // CI: the environment only
  }
  const get = (k) => process.env[k] ?? new RegExp(`^${k}=(.+)$`, 'm').exec(env)?.[1]?.trim()
  const mgmtKey = get('ZG_ACCOUNT_MGMT_KEY')
  const id = get('ZG_ACCOUNT_ID')
  const principal = get('ZG_ACCOUNT_PRINCIPAL')
  if (!mgmtKey || !id || !principal) throw new Error('the test account is missing: run node scripts/v2-account.mjs start <email>, then verify')
  return { id, principal, service: new AccountService(V2_TESTNET.accountService, mgmtKey) }
}

/** Register `key` (an ethers Wallet) in the test account; answers its revoke. */
export async function registerTestKey(key, name = '0gdrive-test') {
  const { id, principal, service } = testAccount()
  const made = await service.registerStorageKey(key, id, principal, name)
  return { keyId: made.id, revoke: () => service.revoke(made.id).catch((e) => console.warn(`revoke ${made.id}: ${e.message}`)) }
}

/** The key's standing on the relayer: { verdict, reason, accountId, … }. */
export function standing(key) {
  return new RelayerClient(V2_TESTNET).standing(key)
}

/** Keys the stand-in below registered this run: revokeTestKeys revokes them. */
const registered = []

/**
 * Stand in for the drive's sign-in (its /_account relay) in a Playwright
 * page or context: any email and code sign in to the test account, and the
 * drive's key registrations (its storage key; a session key, on a new
 * device) are made there with the management key, expiring in a few hours
 * should revokeTestKeys not run. The drive's read-only key (D54) can't be
 * made with a management key: its registration is answered without making
 * it, the account's key list is empty, and a read signed by it is refused
 * as an unknown key's (a suite that reads it stands in for that). Everything
 * else is refused, as the relay would.
 */
export async function mockAccountService(target) {
  const { id, principal, service } = testAccount()
  const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  const soon = () => Math.floor(Date.now() / 1000) + 6 * 3600
  await target.route('**/_account/**', async (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname.replace(/^\/_account/, '')
    const body = req.postData() ? JSON.parse(req.postData()) : undefined
    try {
      if (path === '/v1/auth/email/start') return json(route, 202, {})
      if (path === '/v1/auth/email/verify') {
        if (body?.code === '000000') return json(route, 401, { error: { code: 'bad_code', message: 'the code is wrong' } })
        return json(route, 200, { session: 'test-session', expires_at: soon(), user_id: 'test', created: false, email_bound: true })
      }
      if (path === '/v1/accounts') return json(route, 200, { accounts: [{ id, kind: 'personal', name: 'test', status: 'active', role: 'owner', principal_id: principal }] })
      if (path === '/v1/keys/nonce') return json(route, 200, await service.call('POST', '/v1/keys/nonce'))
      if (/^\/v1\/accounts\/[^/]+\/keys$/.test(path) && req.method() === 'GET') return json(route, 200, { keys: [] })
      if (/^\/v1\/accounts\/[^/]+\/balance$/.test(path) && req.headers()['x-0g-signature'])
        return json(route, 401, { error: { code: 'invalid_credential', message: 'the session, key or signature is invalid or has expired' } })
      const reg = /^\/v1\/accounts\/[^/]+\/(keys|session-keys)$/.exec(path)
      if (reg && req.method() === 'POST' && body?.purpose === 'mgmt') {
        return json(route, 201, { id: 'key-read-standin', type: 'signed', address: body.address, account_id: id, principal_id: principal, kind: 'key', purpose: 'mgmt', name: body.name, scopes: body.scopes, expires_at: 0 })
      }
      if (reg && req.method() === 'POST') {
        const made = await service.call('POST', `/v1/accounts/${id}/keys`, {
          type: 'signed',
          purpose: 'product',
          principal_id: principal,
          name: reg[1] === 'keys' ? body.name : '0gdrive-test-session',
          products: ['storage'],
          expires_at: soon(),
          address: body.address,
          nonce: body.nonce,
          signature: body.signature,
        })
        registered.push(made.id)
        return json(route, 201, made)
      }
      return json(route, 404, { error: { code: 'not_found', message: 'not in the test stand-in' } })
    } catch (e) {
      return json(route, e.status ?? 500, { error: { code: e.code ?? 'error', message: e.message } })
    }
  })
}

/** Revoke the keys this run registered (best effort: they expire anyway). */
export async function revokeTestKeys() {
  const { service } = testAccount()
  for (const k of registered.splice(0)) await service.revoke(k).catch((e) => console.warn(`revoke ${k}: ${e.message}`))
}

/**
 * "Create my drive" as a new user does it: sign in to 0G Storage by email
 * (the stand-in above takes any code), then create.
 */
export async function createDrive(page, { timeout = 120_000 } = {}) {
  await signInByEmail(page, { timeout })
  const create = page.getByRole('button', { name: 'Create my drive' })
  const other = page.getByText('has another wallet’s drive')
  await create.or(other).first().waitFor({ timeout })
  // one drive per account (D48): another run's drive (still running, or left
  // behind by a crash; it goes when its files are deleted) blocks this one
  if (await other.count()) throw new Error('the test account holds another run’s drive: wait for that run, or delete its files')
  await create.click({ timeout })
}

/** Sign in to 0G Storage on the start screen (the stand-in takes any code). */
export async function signInByEmail(page, { timeout = 120_000, email = 'tests@0gdrive.test' } = {}) {
  await page.getByRole('textbox', { name: 'Email address' }).first().fill(email, { timeout })
  await page.getByRole('button', { name: 'Email me a code' }).first().click()
  await page.getByRole('textbox', { name: 'Code from the email' }).first().fill('123456')
  await page.getByRole('button', { name: 'Continue' }).first().click()
}

/** when this run started: its files are the ones stored since (less a minute for clock skew) */
const RUN_STARTED = Date.now() - 60_000

/**
 * The account's files stored since this run started, newest first. The test
 * account holds every run's drives, and any of its keys lists them all, so
 * a run cleans up only after itself.
 */
export async function runFiles(relayer, key) {
  const out = []
  let before
  for (;;) {
    const page = await relayer.list(key, { limit: 100, before }).catch(() => ({ files: [] }))
    for (const f of page.files) {
      const at = f.availableAt < 1e12 ? f.availableAt * 1000 : f.availableAt
      if (at < RUN_STARTED) return out
      out.push(f)
    }
    if (!page.next || page.files.length === 0) return out
    before = page.next
  }
}
