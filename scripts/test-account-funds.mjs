// An account's funds (D50), in the browser (headless Chromium + the drive),
// with an injected wallet (a fresh key: it only signs) and the test
// account's sign-in stand-in (scripts/lib/account.mjs). 0G Pay's top-up and
// the account's "no funds" are stood in for too: the test account is funded,
// and no card is charged. Checks:
// - the relay passes a top-up and its status, refuses anything else in a
//   top-up's body, and checkout ids of any other form;
// - signed in, an unfunded account shows its id (Copy) and Add funds, and
//   holds back Create; the amount is checked ($0.50 to $10,000, cents);
// - Add funds opens Stripe's page in a new tab with the amount in micro-USD
//   and an idempotency key, waits, sees it paid, and Create comes back once
//   the account serves; then the drive is created;
// - the sidebar's Storage has Add funds: a dialog with the id and the form;
//   after a reload (no sign-in) it asks to sign in, and refuses another
//   email's account;
// - 390 px: the panel and the dialog (a bottom sheet) fit, no sideways
//   scroll, buttons at least 44 px tall;
// - signed in, the balance (D53): "reading…" while Pay hasn't answered, then
//   the amount, what's owed, how long it lasts; read again once paid; not
//   shown without a sign-in;
// - the drive's read-only key (D54): signed in, the drive registers it (a
//   signed management key with account:read alone); the sidebar's Storage
//   shows the balance read by it, folded too; after a reload, not signed in,
//   still (a signed read, no session); revoked, the next sign-in registers
//   the next key and reads with it; lasting under a week, it shows as low;
//   390 px: the row fits the sidebar; the relay passes that registration and
//   the signature to the balance alone, and refuses a wider key;
// - the drive's account stopped (D51): a banner over the drive says why,
//   its Add funds opens the dialog, an upload is stopped before sending and
//   points at it; × hides it, it goes once the account serves and comes back
//   on the next stop; a spent budget shows when it resets, without Add funds.
// The drive's files are deleted and the run's keys revoked at the end.
//
//   node scripts/test-account-funds.mjs [http://localhost:5173]
import { chromium } from 'playwright'
import { connectExtension } from './lib/connect.mjs'
import { ethers } from 'ethers'
import { getNetworkConfig, RelayerClient, V2_TESTNET, deriveStorageKey, hexToBytes, signRequest } from '../core/dist/index.js'
import { mockAccountService, revokeTestKeys, runFiles, signInByEmail, testAccount } from './lib/account.mjs'

const base = process.argv[2] ?? 'http://localhost:5173'
const network = getNetworkConfig('testnet', 'turbo')
const provider = new ethers.JsonRpcProvider(network.rpcUrl)
const t0 = Date.now()
const el = () => `[${((Date.now() - t0) / 1000).toFixed(0)}s]`
const step = (m) => console.log(`${el()} ${m}`)

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${el()} ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

// ── the relay: a top-up, its status and the balance pass (the service answers 401 without a session); the rest is refused here
{
  const post = (body) => fetch(`${base}/_account/v1/accounts/acct-x/topups`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
  const got = {
    topup: (await post('{"amount_micros":5000000}')).status,
    extra: (await post('{"amount_micros":5000000,"success_url":"https://evil.example"}')).status,
    zero: (await post('{"amount_micros":0}')).status,
    status: (await fetch(`${base}/_account/v1/accounts/acct-x/topups/cs_test_abc123`)).status,
    otherId: (await fetch(`${base}/_account/v1/accounts/acct-x/topups/tu_123`)).status,
    history: (await fetch(`${base}/_account/v1/accounts/acct-x/topups`)).status,
    balance: (await fetch(`${base}/_account/v1/accounts/acct-x/balance`)).status,
  }
  check(
    'relay: a top-up, its status and the balance reach the service; another body, another id and the history don’t',
    got.topup === 401 && got.status === 401 && got.balance === 401 && got.extra === 403 && got.zero === 403 && got.otherId === 404 && got.history === 404,
    JSON.stringify(got)
  )

  // the read-only key (D54): its registration passes, a wider one doesn't; its signature reaches the balance alone
  // (the service tells a signature it checked, invalid_credential, from none at all, unauthenticated)
  const reg = (extra) =>
    fetch(`${base}/_account/v1/accounts/acct-x/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'signed', purpose: 'mgmt', principal_id: 'p', name: 'x', scopes: ['account:read'], expires_at: 0, ...extra }),
    }).then((r) => r.status)
  const key = ethers.Wallet.createRandom()
  const signed = async (path) => {
    const h = await signRequest(key, 'GET', path)
    const r = await fetch(`${base}/_account${path}`, { headers: h })
    return `${r.status} ${(await r.json().catch(() => ({}))).error?.code}`
  }
  const k = {
    readKey: await reg({}),
    moreScopes: await reg({ scopes: ['account:read', 'keys:create'] }),
    otherScope: await reg({ scopes: ['budgets:manage'] }),
    withProducts: await reg({ products: ['storage'] }),
    bearer: await reg({ type: 'bearer' }),
    balance: await signed('/v1/accounts/acct-x/balance'),
    topupStatus: await signed('/v1/accounts/acct-x/topups/cs_test_abc123'),
  }
  check(
    'relay: the read-only key’s registration reaches the service, a wider one doesn’t; its signature reaches the balance alone',
    k.readKey === 401 && k.moreScopes === 403 && k.otherScope === 403 && k.withProducts === 403 && k.bearer === 403 &&
      k.balance === '401 invalid_credential' && k.topupStatus === '401 unauthenticated',
    JSON.stringify(k)
  )
}

const { id: accountId } = testAccount()
const wallet = ethers.Wallet.createRandom()
const browser = await chromium.launch()
const errors = []
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
await mockAccountService(context)

// 0G Pay's top-up, stood in: a checkout opened, then paid at the third look
const STRIPE = 'https://checkout.stripe.test/c/pay/cs_test_fake1'
const topups = []
let looks = 0
let paid = false
let balanceReads = 0
/** the account stands stopped until "paid" (then the relayer answers: the test account serves) */
let unfunded = true
/** why it stands stopped */
let stopWith = { reason: 'no_funds' }
/** /v1/accounts answers another account (another email's) */
let otherAccount = false
/** the drive's read-only keys (D54), as registered (their bodies), and those revoked since */
const readKeys = []
const revokedReadKeys = new Set()
/** the last signed read of the balance: by which key, with a session or not */
let signedRead = null
/** how long the balance lasts, read by the key */
let runwayDays = 21
const liveReadKey = (address) => readKeys.some((k) => k.address.toLowerCase() === address.toLowerCase()) && !revokedReadKeys.has(address.toLowerCase())
const json = (route, status, body, headers = {}) => route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(body) })
await context.route('**/_account/**', async (route) => {
  const req = route.request()
  const path = new URL(req.url()).pathname.replace(/^\/_account/, '')
  const body = req.postData() ? JSON.parse(req.postData()) : undefined
  if (path === '/v1/accounts' && otherAccount) {
    return json(route, 200, { accounts: [{ id: 'acct-someone-else', kind: 'personal', name: 'x', status: 'active', role: 'owner', principal_id: 'p' }] })
  }
  if (req.method() === 'POST' && /\/topups$/.test(path)) {
    topups.push({ path, body: JSON.parse(req.postData()), idem: req.headers()['idempotency-key'] })
    return json(route, 201, { id: 'cs_test_fake1', url: STRIPE })
  }
  // the read-only key: the account's live keys, its registration (an address once, ever), reads it signs
  if (req.method() === 'GET' && /\/keys$/.test(path)) {
    return json(route, 200, { keys: readKeys.filter((k) => liveReadKey(k.address)).map((k) => ({ id: `key-${k.address}`, type: 'signed', address: k.address, purpose: 'mgmt', kind: 'key', name: k.name, expires_at: 0 })) })
  }
  if (req.method() === 'POST' && /\/keys$/.test(path) && body?.purpose === 'mgmt') {
    if (readKeys.some((k) => k.address.toLowerCase() === body.address.toLowerCase())) return json(route, 409, { error: { code: 'key_taken', message: 'that key is registered already' } })
    readKeys.push(body)
    return json(route, 201, { id: `key-${body.address}`, type: 'signed', address: body.address, account_id: accountId, kind: 'key', purpose: 'mgmt', name: body.name, scopes: body.scopes, expires_at: 0 })
  }
  if (req.method() === 'GET' && /\/balance$/.test(path) && req.headers()['x-0g-signature']) {
    const h = req.headers()
    const signer = ethers.verifyMessage(`0g-account|GET|${path}|${h['x-0g-timestamp']}|${ethers.sha256(new Uint8Array()).slice(2)}`, h['x-0g-signature'])
    if (!liveReadKey(signer)) return json(route, 401, { error: { code: 'invalid_credential', message: 'the session, key or signature is invalid or has expired' } })
    signedRead = { signer, session: Boolean(h.authorization), fresh: Math.abs(Number(h['x-0g-timestamp']) - Date.now() / 1000) < 10 }
    const money = paid ? { live_micros: 6_000_000, debt_micros: 0, runway_secs: runwayDays * 86400 } : { live_micros: 0, debt_micros: 1_250_000, runway_secs: 0 }
    return json(route, 200, { balances: [{ product: 'storage', spendable_micros: money.live_micros, recurring_micros: 285_714, ...money, read_at: Math.floor(Date.now() / 1000) }] })
  }
  if (req.method() === 'GET' && /\/balance$/.test(path)) {
    // the first read: Pay not read yet (zeros, read_at 0); then owing, until paid; then funded for 3 weeks
    balanceReads++
    const read_at = balanceReads === 1 ? 0 : Math.floor(Date.now() / 1000)
    const money = balanceReads === 1 ? { live_micros: 0, debt_micros: 0 } : paid ? { live_micros: 6_000_000, debt_micros: 0, runway_secs: 21 * 86400 } : { live_micros: 0, debt_micros: 1_250_000, runway_secs: 0 }
    return json(route, 200, { balances: [{ product: 'storage', spendable_micros: money.live_micros, recurring_micros: 285_714, ...money, read_at }] })
  }
  if (req.method() === 'GET' && /\/topups\/cs_test_fake1$/.test(path)) {
    looks++
    paid = looks >= 3
    if (paid) unfunded = false
    return json(route, 200, { paid, credited_micros: paid ? 7_250_000 : 0 })
  }
  return route.fallback()
})
await context.route(`${V2_TESTNET.relayer}/v1/standing**`, async (route) => {
  if (!unfunded) return route.fallback()
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET' }
  if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
  return json(route, 200, { accountId, principalId: 'p', keyId: 'k', verdict: 'stop', ...stopWith }, cors)
})
await context.route('https://checkout.stripe.test/**', (route) =>
  route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Stripe stand-in</title><p>card page</p>' })
)

const page = await context.newPage()
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
await page.exposeFunction('__eth', async (method, params) => {
  try {
    switch (method) {
      case 'eth_requestAccounts':
      case 'eth_accounts':
        return { ok: [wallet.address] }
      case 'eth_chainId':
        return { ok: network.chainIdHex.toLowerCase() }
      case 'net_version':
        return { ok: String(network.chainId) }
      case 'wallet_switchEthereumChain':
      case 'wallet_addEthereumChain':
        return { ok: null }
      case 'personal_sign': {
        const [data] = params
        return { ok: await wallet.signMessage(ethers.isHexString(data) ? ethers.getBytes(data) : data) }
      }
      default:
        return { ok: await provider.send(method, params ?? []) }
    }
  } catch (e) {
    return { err: e.shortMessage ?? e.message }
  }
})
await context.addInitScript(() => {
  window.ethereum = {
    async request({ method, params }) {
      const r = await window.__eth(method, params)
      if (r.err) throw Object.assign(new Error(r.err), { code: -32000 })
      return r.ok
    },
    on() {},
    removeListener() {},
  }
})

/** Does every element matching `sel` fit a 390 px page, with no sideways scroll; its buttons at least 44 px tall? */
const fits390 = (sel) =>
  page.evaluate((sel) => {
    const parts = [...document.querySelectorAll(`${sel}, ${sel} *`)].filter((e) => e.getClientRects().length).map((e) => e.getBoundingClientRect())
    const buttons = [...document.querySelectorAll(`${sel} .btn`)].filter((e) => e.getClientRects().length).map((e) => Math.round(e.getBoundingClientRect().height))
    const wide = [...document.querySelectorAll('body *')]
      .filter((e) => e.getClientRects().length && e.getBoundingClientRect().right > 390.5)
      .slice(0, 20)
      .map((e) => `${e.tagName.toLowerCase()}.${e.className} ${Math.round(e.getBoundingClientRect().left)}-${Math.round(e.getBoundingClientRect().right)}`)
    return {
      wide,
      inside: parts.length > 0 && parts.every((r) => r.left >= -0.5 && r.right <= 390.5),
      buttons,
      tall: buttons.every((h) => h >= 44),
      scroll: document.documentElement.scrollWidth - window.innerWidth,
    }
  }, sel)

const create = page.getByRole('button', { name: 'Create my drive' })
let masterKeyHex = null
try {
  await page.goto(base)
  await page.evaluate(() => localStorage.setItem('0gdrive:smart-search', 'off'))
  await page.reload()
  await connectExtension(page)
  await signInByEmail(page)

  // ── unfunded: the id, Add funds, Create held back
  const panel = page.locator('.setup-funds')
  await panel.waitFor({ timeout: 120_000 })
  const shown = {
    text: /no funds yet/.test(await panel.textContent()),
    id: await panel.locator('.funds-id code').textContent(),
    copy: await panel.getByRole('button', { name: 'Copy your 0G Storage account id' }).isVisible(),
    createDisabled: await create.isDisabled(),
  }
  check('an unfunded account: says so, shows its id to copy, and holds back Create', shown.text && shown.id === accountId && shown.copy && shown.createDisabled, JSON.stringify({ ...shown, id: shown.id === accountId }))

  // the balance, signed in: reading (Pay not read yet), then what's owed
  const bal = panel.locator('.funds-balance')
  const owing = await bal.getByText('owes $1.25').waitFor({ timeout: 30_000 }).then(() => true, () => false)
  check('signed in: the balance shows, asked again while Pay hadn’t answered: $0.00, owes $1.25', owing && /\$0\.00/.test(await bal.textContent()) && balanceReads >= 2,
    JSON.stringify({ text: await bal.textContent().catch(() => null), reads: balanceReads }))

  // the amount is checked
  const amount = page.getByRole('textbox', { name: 'Amount in US dollars' })
  const payBtn = page.getByRole('button', { name: 'Add funds by card' })
  const verdicts = {}
  for (const v of ['0.2', '20000', '5.555', 'abc', '7.25']) {
    await amount.fill(v)
    const err = page.locator('.account-funds .error-text')
    verdicts[v] = { enabled: await payBtn.isEnabled(), error: (await err.count()) ? await err.first().textContent() : null }
  }
  check(
    'the amount: under $0.50, over $10,000, past cents and not a number are refused, with a reason; $7.25 is fine',
    ['0.2', '20000', '5.555', 'abc'].every((v) => !verdicts[v].enabled && verdicts[v].error) && verdicts['7.25'].enabled && !verdicts['7.25'].error,
    JSON.stringify(verdicts)
  )

  // 390 px: the panel on the start screen
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(300)
  const phone1 = await fits390('.setup-funds')
  check('390 px: the funds panel fits, no sideways scroll, its buttons 44 px tall', phone1.inside && phone1.tall && phone1.scroll <= 0, JSON.stringify(phone1))
  await page.setViewportSize({ width: 1280, height: 900 })

  // ── Add funds: Stripe's page in a new tab; waits; paid; Create comes back
  const popup = context.waitForEvent('page')
  await payBtn.click()
  const tab = await popup
  await tab.waitForURL(STRIPE, { timeout: 30_000 }).catch(() => undefined)
  const waiting = await page.getByText('Waiting for your payment').isVisible()
  check(
    'Add funds: Stripe’s page opens in a new tab; the top-up is $7.25 in micro-USD, with an idempotency key; the drive waits',
    tab.url() === STRIPE && topups.length === 1 && topups[0].body.amount_micros === 7_250_000 && Object.keys(topups[0].body).length === 1 && /^[\w-]{20,}$/.test(topups[0].idem ?? '') && waiting,
    JSON.stringify({ tab: tab.url(), topups: topups.map((t) => ({ ...t, path: t.path.replace(accountId, '<account>') })), waiting })
  )
  check('…and the again-link points at the same page', (await page.getByRole('link', { name: 'Open the payment page' }).getAttribute('href')) === STRIPE)
  await tab.close()

  await create.and(page.locator(':enabled')).waitFor({ timeout: 60_000 })
  check('paid: the drive sees it by itself, the panel goes and Create is back', paid && !(await panel.count()) && (await create.isEnabled()), `looks ${looks}`)

  await create.click()
  await page.getByRole('button', { name: 'New folder', exact: true }).waitFor({ timeout: 5 * 60_000 })
  masterKeyHex = await page.evaluate((a) => localStorage.getItem('0gdrive:masterkey:' + a.toLowerCase()), wallet.address)
  step('drive created')

  // ── the sidebar: Storage has Add funds
  await page.waitForFunction(() => /Active/.test(document.querySelector('.sec-row[data-row="storage"] .sec-status')?.textContent ?? ''), null, { timeout: 60_000 })
  const fundsRow = page.locator('.sec-row[data-row="funds"]')
  await fundsRow.getByRole('button', { name: 'Add funds' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add funds' })
  await dialog.waitFor()
  await dialog.locator('.funds-balance', { hasText: '$6.00' }).waitFor({ timeout: 15_000 }).catch(() => undefined)
  const d1 = {
    active: /is active/.test(await dialog.textContent()),
    id: (await dialog.locator('.funds-id code').textContent()) === accountId,
    form: await dialog.getByRole('button', { name: 'Add funds by card' }).isVisible(),
    balance: await dialog.locator('.funds-balance').textContent().catch(() => null),
  }
  check('sidebar: Add funds opens a dialog: the account active, its id, the card form, the balance read again once paid (still signed in)',
    d1.active && d1.id && d1.form && /\$6\.00/.test(d1.balance ?? '') && /lasts about 3 weeks/.test(d1.balance ?? ''), JSON.stringify(d1))

  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(300)
  const phone2 = await fits390('.funds-modal')
  const sheet = await dialog.evaluate((e) => Math.round(window.innerHeight - e.getBoundingClientRect().bottom))
  check('390 px: the dialog is a bottom sheet that fits, its buttons 44 px tall', phone2.inside && phone2.tall && phone2.scroll <= 0 && sheet === 0, JSON.stringify({ ...phone2, sheet }))
  await page.keyboard.press('Escape')
  check('Escape closes it', !(await dialog.count()))
  await page.setViewportSize({ width: 1280, height: 900 })

  // ── the read-only key (D54): registered on sign-in; the sidebar shows the balance it reads
  const balRow = page.locator('.sec-row[data-row="balance"]')
  const k1 = readKeys[0]
  check('signed in: the drive registers its read-only key: signed, a management key with account:read alone, no expiry',
    readKeys.length === 1 && k1.type === 'signed' && k1.purpose === 'mgmt' && JSON.stringify(k1.scopes) === '["account:read"]' && k1.products === undefined && k1.name === '0GDrive balance' && k1.expires_at === 0 && /^0x/.test(k1.signature ?? ''),
    JSON.stringify(readKeys.map((k) => ({ ...k, address: '…', signature: k.signature ? '…' : null, principal_id: '…', nonce: '…' }))))
  await balRow.getByText('$6.00').waitFor({ timeout: 30_000 }).catch(() => undefined)
  const row1 = await balRow.textContent().catch(() => null)
  const storageSec = page.locator('.sidebar-sec[data-guide="storage"]')
  await storageSec.locator('.sec-fold').click()
  const summary = await storageSec.locator('.sec-summary').textContent().catch(() => null)
  await storageSec.locator('.sec-fold').click()
  check('the sidebar’s Storage shows the balance, read by that key: $6.00, lasts about 3 weeks; folded, “Active · $6.00”',
    /\$6\.00/.test(row1 ?? '') && /lasts about 3 weeks/.test(row1 ?? '') && signedRead?.signer === k1.address && signedRead.fresh && /Active · \$6\.00/.test(summary ?? ''),
    JSON.stringify({ row1, summary, signedRead: signedRead && { ...signedRead, signer: signedRead.signer === k1.address } }))

  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('.nav-toggle').click()
  await page.waitForTimeout(400)
  const phone4 = await fits390('.sidebar-sec[data-guide="storage"]')
  const rowBox = await balRow.locator('.sec-balance').boundingBox().catch(() => null)
  check('390 px: the balance fits the open sidebar, no sideways scroll', phone4.inside && phone4.scroll <= 0 && !!rowBox && rowBox.x + rowBox.width <= 390.5, JSON.stringify({ ...phone4, rowBox }))
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 1280, height: 900 })

  // ── after a reload: no sign-in; the dialog asks for one, and refuses another email's account
  signedRead = null
  await page.reload()
  await page.getByRole('button', { name: 'New folder', exact: true }).waitFor({ timeout: 3 * 60_000 })
  await balRow.getByText('$6.00').waitFor({ timeout: 60_000 }).catch(() => undefined)
  check('after a reload, not signed in: the balance still shows, read by the key alone (signed, no session)',
    /\$6\.00/.test((await balRow.textContent().catch(() => null)) ?? '') && signedRead?.signer === k1.address && signedRead.session === false,
    JSON.stringify({ row: await balRow.textContent().catch(() => null), signedRead: signedRead && { session: signedRead.session } }))
  // that key revoked (by its owner, at 0G): the next sign-in below registers the next one
  revokedReadKeys.add(k1.address.toLowerCase())
  await page.locator('.sec-row[data-row="funds"]').getByRole('button', { name: 'Add funds' }).click()
  await dialog.waitFor()
  const asks = (await dialog.getByRole('textbox', { name: 'Email address' }).isVisible()) && !(await dialog.locator('.funds-balance').count()) && /To see your balance/.test(await dialog.textContent())
  otherAccount = true
  await dialog.getByRole('textbox', { name: 'Email address' }).fill('someone@0gdrive.test')
  await dialog.getByRole('button', { name: 'Email me a code' }).click()
  await dialog.getByRole('textbox', { name: 'Code from the email' }).fill('123456')
  await dialog.getByRole('button', { name: 'Sign in' }).click()
  const refused = await dialog.getByText('isn’t this drive’s').waitFor({ timeout: 30_000 }).then(() => true, () => false)
  check('after a reload, Add funds asks to sign in, and refuses another email’s account', asks && refused && !(await dialog.getByRole('button', { name: 'Add funds by card' }).count()), JSON.stringify({ asks, refused }))
  otherAccount = false
  await dialog.getByRole('textbox', { name: 'Code from the email' }).fill('123456')
  await dialog.getByRole('button', { name: 'Sign in' }).click()
  const form = await dialog.getByRole('button', { name: 'Add funds by card' }).waitFor({ timeout: 30_000 }).then(() => true, () => false)
  check('…signed in to the drive’s own account, the card form shows', form)
  await page.keyboard.press('Escape')
  // not cleared first: the sign-in's registration and read can land before the dialog closes
  // (the revoked key's reads are refused, so a read by the second key can only be this one)
  for (let i = 0; i < 30 && !(readKeys.length === 2 && signedRead?.signer === readKeys[1].address); i++) await page.waitForTimeout(500)
  check('the key revoked: that sign-in registers the next one (the first is spent), and the balance reads with it',
    readKeys.length === 2 && readKeys[1].address !== k1.address && signedRead?.signer === readKeys[1].address && /\$6\.00/.test((await balRow.textContent().catch(() => null)) ?? ''),
    JSON.stringify({ keys: readKeys.length, second: signedRead?.signer === readKeys[1]?.address }))

  // ── the account stops: the banner over the drive (and the balance lasts 2 days: low)
  unfunded = true
  runwayDays = 2
  await page.reload()
  const banner = page.locator('.stopped-banner')
  await banner.waitFor({ timeout: 3 * 60_000 })
  const b1 = { text: /run out of funds/.test(await banner.textContent()), add: await banner.getByRole('button', { name: 'Add funds' }).isVisible() }
  await banner.getByRole('button', { name: 'Add funds' }).click()
  await dialog.waitFor()
  b1.dialog = /can’t store files now/.test(await dialog.textContent())
  await page.keyboard.press('Escape')
  check('stopped: a banner says the account ran out of funds; its Add funds opens the dialog', b1.text && b1.add && b1.dialog, JSON.stringify(b1))
  await balRow.getByText('about 2 days').waitFor({ timeout: 30_000 }).catch(() => undefined)
  check('a balance lasting under a week shows as low', (await balRow.locator('.sec-balance.low').count()) === 1 && /lasts about 2 days/.test((await balRow.textContent().catch(() => null)) ?? ''),
    await balRow.textContent().catch(() => null))

  await page.setInputFiles('.dropzone input[type=file]', [{ name: 'stopped.txt', mimeType: 'text/plain', buffer: Buffer.from('not sent\n') }])
  const told = await page.locator('.activity li', { hasText: 'Upload stopped' }).first().waitFor({ timeout: 30_000 }).then(() => true, () => false)
  const said = told ? await page.locator('.activity li', { hasText: 'Upload stopped' }).first().textContent() : ''
  check('an upload is stopped before sending, and the log points at Add funds', told && /run out of funds/.test(said) && /Add funds/.test(said), said)

  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(300)
  const phone3 = await fits390('.stopped-banner')
  check('390 px: the banner fits, no sideways scroll, its buttons 44 px tall', phone3.inside && phone3.tall && phone3.scroll <= 0, JSON.stringify(phone3))
  await page.setViewportSize({ width: 1280, height: 900 })

  await banner.getByRole('button', { name: 'Hide this notice' }).click()
  const hidden = !(await banner.count())
  // serving again (the next read, ≤ 30 s), then a budget spent: the banner is back, with when it resets
  unfunded = false
  await page.waitForFunction(() => /Active/.test(document.querySelector('.sec-row[data-row="storage"] .sec-status')?.textContent ?? ''), null, { timeout: 60_000 })
  stopWith = { reason: 'key_budget', resetsAt: Math.floor(Date.now() / 1000) + 3 * 86400 }
  unfunded = true
  await banner.waitFor({ timeout: 60_000 })
  const b2 = { text: await banner.textContent(), add: await banner.getByRole('button', { name: 'Add funds' }).count() }
  check('× hides it; serving again and stopped on a budget, it is back: when the budget resets, no Add funds',
    hidden && /budget is spent until/.test(b2.text) && b2.add === 0, JSON.stringify({ hidden, ...b2 }))
} catch (e) {
  check('run completed', false, e.message.split('\n').slice(0, 6).join(' | '))
} finally {
  await browser.close()
  if (masterKeyHex) {
    const key = deriveStorageKey(hexToBytes(masterKeyHex))
    const relayer = new RelayerClient(V2_TESTNET)
    const files = await runFiles(relayer, key)
    for (const f of files) await relayer.delete(key, f.dataHash).catch(() => undefined)
    step(`deleted the drive's ${files.length} files`)
  }
  await revokeTestKeys()
}

if (errors.length) console.log(errors.join('\n'))
const passed = results.filter((r) => r.ok).length
console.log(`${passed}/${results.length} checks passed`)
process.exit(passed === results.length && errors.length === 0 ? 0 : 1)
