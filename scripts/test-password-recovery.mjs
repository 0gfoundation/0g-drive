// Recovery password, in the browser (headless Chromium + dev server), with
// an injected wallet backed by a FRESH key,
// on 0G Storage V2:
//   create drive (recovery included) + upload a file
//   set the password (dialog: mismatch / too short rejected; no wallet
//   prompt) → status shows it, also after a reload; change it
//   a browser with NO wallet opens the drive read-only with address +
//   password: wrong / old password refused, file listed and previewed,
//   no upload / new-folder / move / rename controls, and no thumbnails
//   saved on that device (the owner's browser does save them)
//   …but deleting works there (D55): a file to trash, then forever; then
//   "Delete everything…" (typed DELETE) deletes every file the account
//   stores and closes the drive, the start screen saying so
//   an address without a drive gets a clear error
//   a second drive, then a browser with the email alone (no wallet, no
//   password): "Delete everything in this account" deletes its files too
//   390 px: the lost-wallet panel with that link, and the typed dialog
// The test account holds every run's drives: the relayer's listing is cut
// to this run's files in those pages, so only they can go. Whatever is left
// is deleted at the end.
//
//   node scripts/test-password-recovery.mjs [http://localhost:5173]
import { chromium } from 'playwright'
import { connectExtension } from './lib/connect.mjs'
import { ethers } from 'ethers'
import { resolve } from 'node:path'
import { getNetworkConfig, RelayerClient, V2_TESTNET, deriveStorageKey, hexToBytes } from '../core/dist/index.js'
import { createDrive, mockAccountService, revokeTestKeys, runFiles, signInByEmail } from './lib/account.mjs'

const base = process.argv[2] ?? 'http://localhost:5173'
/** this run's files are the ones stored since (less a minute for clock skew) */
const RUN_STARTED = Date.now() - 60_000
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

const wallet = ethers.Wallet.createRandom().connect(provider)
step(`fresh wallet ${wallet.address}`)

const browser = await chromium.launch()
const errors = []
const prompts = { tx: 0, sign: 0 }

async function openWithWallet() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  await mockAccountService(context)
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
          prompts.sign++
          const [data] = params
          return { ok: await wallet.signMessage(ethers.isHexString(data) ? ethers.getBytes(data) : data) }
        }
        case 'eth_sendTransaction': {
          prompts.tx++
          const [tx] = params
          const sent = await wallet.sendTransaction({
            to: tx.to,
            data: tx.data,
            value: tx.value ? BigInt(tx.value) : 0n,
            gasLimit: tx.gas ? BigInt(tx.gas) : undefined,
          })
          return { ok: sent.hash }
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
      isMetaMask: true,
      async request({ method, params }) {
        const r = await window.__eth(method, params)
        if (r.err) throw Object.assign(new Error(r.err), { code: -32000 })
        return r.ok
      },
      on() {},
      removeListener() {},
    }
  })
  return { context, page }
}

const CAT = Buffer.from(await (await fetch('https://huggingface.co/datasets/Xenova/transformers.js-docs/resolve/main/cats.jpg')).arrayBuffer())

/** Grid view, wait for the photo's sharp thumbnail, count thumbnails saved in IndexedDB. */
async function gridThumbsSaved(page) {
  await page.getByTitle('Grid view').click()
  await page.locator('img.tile-thumb[src^="blob:"]').first().waitFor({ timeout: 3 * 60_000 })
  await page.waitForTimeout(1000) // the save is fire-and-forget
  const n = await page.evaluate(() => new Promise((res) => {
    const req = indexedDB.open('0gdrive-thumbs')
    req.onsuccess = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('thumbs')) return res(0)
      const c = db.transaction('thumbs').objectStore('thumbs').count()
      c.onsuccess = () => res(c.result)
      c.onerror = () => res(-1)
    }
    req.onerror = () => res(-1)
  }))
  await page.getByTitle('List view').click()
  return n
}

/** Cut the relayer's listing, in this context, to this run's files: the test account holds other runs' drives too. */
async function onlyThisRun(context) {
  await context.route(`${V2_TESTNET.relayer}/v1/files?*`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const res = await route.fetch()
    const body = await res.json().catch(() => null)
    if (!body?.files) return route.fulfill({ response: res })
    const files = body.files.filter((f) => (f.availableAt < 1e12 ? f.availableAt * 1000 : f.availableAt) >= RUN_STARTED)
    // past this run's files, no more pages
    return route.fulfill({ response: res, json: { ...body, files, next: files.length === body.files.length ? body.next : undefined } })
  })
}

/** Are all these files gone from the relayer (a read answers 404)? Waits out a short lag. */
async function allGone(hashes, signer) {
  const relayer = new RelayerClient(V2_TESTNET)
  const left = new Set(hashes)
  for (let i = 0; i < 20 && left.size; i++) {
    for (const h of [...left]) await relayer.head(h, 1, { signer }).then(() => undefined, (e) => e.status === 404 && left.delete(h))
    if (left.size) await new Promise((r) => setTimeout(r, 3000))
  }
  return left.size === 0
}

/** "Delete everything" asked: a typed DELETE, a lower-case one refused first. The count it names. */
async function confirmDeleteEverything(page) {
  const dialog = page.getByRole('dialog', { name: 'Delete everything in your account?' })
  await dialog.waitFor({ timeout: 2 * 60_000 })
  const message = await dialog.locator('.ask-message').textContent()
  await dialog.getByRole('textbox', { name: 'Type DELETE to confirm' }).fill('delete')
  await dialog.getByRole('button', { name: 'Delete everything' }).click()
  const refused = (await dialog.count()) === 1 && /in capitals/.test(await dialog.textContent())
  await dialog.getByRole('textbox', { name: 'Type DELETE to confirm' }).fill('DELETE')
  await dialog.getByRole('button', { name: 'Delete everything' }).click()
  return { message, refused, count: Number(/All (\d+) files/.exec(message ?? '')?.[1] ?? -1) }
}

const CONTENT = 'Passport scan notes — recover me. ' + Date.now()
const PW1 = 'copper lantern orbit meadow'
const PW2 = 'violet harbor sixteen kites'
let masterKeyHex = null
let masterKeyHex2 = null

try {
  const { context, page } = await openWithWallet()
  await page.goto(base)
  await connectExtension(page)
  await createDrive(page)
  await page.getByRole('button', { name: 'New folder', exact: true }).waitFor({ timeout: 5 * 60_000 })
  masterKeyHex = await page.evaluate((a) => localStorage.getItem('0gdrive:masterkey:' + a.toLowerCase()), wallet.address)
  await page.setInputFiles('.dropzone input[type=file]', [
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from(CONTENT) },
    { name: 'cat.jpg', mimeType: 'image/jpeg', buffer: CAT },
  ])
  await page.locator('table .fname-btn', { hasText: 'notes.txt' }).waitFor({ timeout: 8 * 60_000 })
  check('owner\'s browser saves thumbnails (control)', (await gridThumbsSaved(page)) > 0)
  await page.locator('.sec-row[data-row=recovery] .sec-ok').waitFor({ timeout: 60_000 })
  step('drive created (recovery on), file uploaded')

  // ── set the password ──
  await page.getByRole('button', { name: 'Set recovery password' }).click()
  await page.fill('input[placeholder^="new password"]', 'short pw')
  await page.fill('input[placeholder="type it again"]', 'short pw')
  await page.getByRole('button', { name: 'Set password' }).click()
  const shortErr = await page.locator('.modal .error-text').textContent()
  await page.fill('input[placeholder^="new password"]', PW1)
  await page.fill('input[placeholder="type it again"]', PW1 + 'x')
  await page.getByRole('button', { name: 'Set password' }).click()
  const mismatchErr = await page.locator('.modal .error-text').textContent()
  check('too-short and mismatched passwords rejected before any prompt',
    /at least 12/.test(shortErr) && /don’t match/.test(mismatchErr), `${shortErr} | ${mismatchErr}`)
  const before = { ...prompts }
  await page.fill('input[placeholder="type it again"]', PW1)
  await page.getByRole('button', { name: 'Set password' }).click()
  await page.locator('.sec-row[data-row=password] .sec-ok').waitFor({ timeout: 5 * 60_000 })
  check('password set with no wallet prompt, sidebar shows "✓ Set  Change"',
    prompts.sign === before.sign && prompts.tx === before.tx &&
      (await page.getByRole('button', { name: 'Change recovery password' }).count()) === 1,
    JSON.stringify({ sign: prompts.sign - before.sign, tx: prompts.tx - before.tx }))

  const secLayout = () => page.$$eval('[data-guide="security"] .sec-row', (els) => els.map((e) => {
    const r = (sel) => {
      const el = e.querySelector(sel)
      return el && el.textContent ? el.getBoundingClientRect() : null
    }
    const label = r('.sec-label'), status = r('.sec-status > *'), action = r('.sec-act > *')
    return {
      row: e.dataset.row,
      label: Math.round(label.left),
      status: status && Math.round(status.left),
      action: action && Math.round(action.right),
      text: e.textContent,
    }
  }))
  const aligned = (rows) => {
    const one = (k) => new Set(rows.map((x) => x[k]).filter((v) => v !== null)).size === 1
    return one('label') && one('status') && one('action')
  }
  let layout = await secLayout()
  check('security rows: labels, statuses and actions each in one column',
    aligned(layout), JSON.stringify(layout.map((x) => `${x.row}@${x.label}/${x.status}/${x.action}: ${x.text}`)))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: 'Folders and settings' }).click()
  await page.waitForTimeout(400)
  layout = await secLayout()
  const overflow = await page.$eval('.sidebar', (el) => el.scrollWidth - el.clientWidth)
  check('…also at phone width, no overflow', aligned(layout) && overflow <= 0,
    JSON.stringify({ overflow, cols: layout.map((x) => `${x.label}/${x.status}/${x.action}`) }))
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 1280, height: 900 })

  await page.reload() // reconnects by itself
  await page.locator('.sec-row[data-row=password] .sec-ok').waitFor({ timeout: 3 * 60_000 })
  check('status read back from 0G after reload', true)

  // ── change it ──
  await page.getByRole('button', { name: 'Change recovery password' }).click()
  const title = await page.locator('.modal h2').textContent()
  const warn = await page.locator('.modal').textContent()
  await page.fill('input[placeholder^="new password"]', PW2)
  await page.fill('input[placeholder="type it again"]', PW2)
  await page.getByRole('button', { name: 'Change password' }).click()
  await page.locator('.modal').waitFor({ state: 'detached', timeout: 5 * 60_000 })
  check('change dialog says it replaces the old password', title === 'Change recovery password' && /stops working/.test(warn))
  await context.close()

  // ── no wallet at all: open read-only ──
  const ro = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  await mockAccountService(ro)
  await onlyThisRun(ro)
  const p2 = await ro.newPage()
  p2.on('pageerror', (e) => errors.push(`ro pageerror: ${e.message}`))
  await p2.goto(base)
  await p2.getByRole('button', { name: 'Open your drive with its recovery password' }).click()
  await signInByEmail(p2)
  await p2.fill('input[placeholder^="drive\'s wallet address"]', wallet.address)
  const tryPw = async (pw) => {
    await p2.fill('.lost-wallet input[type=password]', pw)
    await p2.getByRole('button', { name: 'Open drive' }).click()
    await p2.waitForTimeout(300) // the previous error clears on submit
    await p2.waitForFunction(() => document.querySelector('.lost-wallet .error-text') || document.querySelector('.ro-badge'), null, { timeout: 2 * 60_000 })
    return p2.locator('.lost-wallet .error-text').textContent({ timeout: 1000 }).catch(() => null)
  }
  const wrong = await tryPw('not the password at all')
  const old = await tryPw(PW1)
  check('wrong and old (replaced) passwords refused', /Wrong recovery password/.test(wrong ?? '') && /Wrong recovery password/.test(old ?? ''), `${wrong} | ${old}`)
  const t = Date.now()
  await tryPw(PW2)
  await p2.locator('table .fname-btn', { hasText: 'notes.txt' }).waitFor({ timeout: 3 * 60_000 })
  check('new password opens the drive read-only, file listed', (await p2.locator('.ro-badge').count()) === 1, `${((Date.now() - t) / 1000).toFixed(1)} s`)
  const controls = await p2.evaluate(() => ({
    dropzone: !!document.querySelector('.dropzone'),
    newFolder: [...document.querySelectorAll('button')].some((b) => b.textContent.includes('New folder')),
    move: !!document.querySelector('[aria-label="Move to…"]'),
    rename: !!document.querySelector('[aria-label="Rename"]'),
    trash: !!document.querySelector('[aria-label="Move to trash"]'),
    download: !!document.querySelector('[aria-label="Download"]'),
  }))
  check('no upload / new folder / move / rename controls; download and trash kept (D55)',
    !controls.dropzone && !controls.newFolder && !controls.move && !controls.rename && controls.trash && controls.download, JSON.stringify(controls))
  await p2.locator('table .fname-btn', { hasText: 'notes.txt' }).click()
  await p2.locator('.preview-text').waitFor({ timeout: 3 * 60_000 })
  const text = await p2.textContent('.preview-text')
  check('file previews and decrypts', text === CONTENT, JSON.stringify(text.slice(0, 30)))
  const stored = await p2.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('0gdrive:masterkey:')))
  check('drive key not saved on this device', stored.length === 0, JSON.stringify(stored))
  await p2.keyboard.press('Escape')
  const roThumbs = await gridThumbsSaved(p2)
  check('read-only: photo thumbnail shown but not saved on this device', roThumbs === 0, `${roThumbs} saved`)
  const rows = await p2.$$eval('.sec-row', (els) => els.map((e) => e.dataset.row))
  check('read-only sidebar: only the key file row', JSON.stringify(rows) === '["key-file"]', JSON.stringify(rows))

  // ── read-only, deleting (D55): a file to trash, then forever
  const row = (name) => p2.locator('tr', { has: p2.locator('.fname-btn', { hasText: name }) })
  await row('cat.jpg').getByRole('button', { name: 'Move to trash' }).click()
  await row('cat.jpg').waitFor({ state: 'detached', timeout: 2 * 60_000 })
  await p2.locator('.nav-item', { hasText: 'Trash' }).click()
  await row('cat.jpg').waitFor({ timeout: 2 * 60_000 })
  const note = await p2.locator('.trash-note').textContent()
  await row('cat.jpg').getByRole('button', { name: 'Delete forever' }).click()
  await p2.getByRole('alertdialog').getByRole('button', { name: 'Delete forever' }).click()
  await row('cat.jpg').waitFor({ state: 'detached', timeout: 3 * 60_000 })
  check('read-only: a file goes to trash, then is deleted forever; the trash says it costs until then',
    !(await row('cat.jpg').count()) && /still stored, and paid for/.test(note ?? ''), note)
  await p2.locator('.nav-item', { hasText: 'My Drive' }).click()

  // ── read-only: delete everything
  // listed here first: the listing lags both a delete (it may still hold what was just deleted forever) and a store
  // (the root the delete forever just saved may not be in it yet), so the page may name fewer or more
  const listed1 = await runFiles(new RelayerClient(V2_TESTNET), deriveStorageKey(hexToBytes(masterKeyHex)))
  await p2.getByRole('button', { name: 'Delete everything…' }).click()
  const asked = await confirmDeleteEverything(p2)
  await p2.locator('.lost-emptied').waitFor({ timeout: 5 * 60_000 })
  const said = await p2.locator('.lost-emptied').textContent()
  const gone1 = await allGone(listed1.map((f) => f.dataHash.replace(/^0x/, "")), deriveStorageKey(hexToBytes(masterKeyHex)))
  check('read-only: “Delete everything…” names what goes, wants DELETE typed, deletes every file of the account, then closes the drive and says so',
    asked.refused && asked.count > 0 && /Deleted all \d+ files/.test(said ?? '') && !(await p2.locator('.ro-badge').count()) && gone1,
    JSON.stringify({ ...asked, message: undefined, listed: listed1.length, said, gone: gone1 }))
  await ro.close()

  // ── an address without a drive ──
  const none = await browser.newContext()
  await mockAccountService(none)
  const p3 = await none.newPage()
  await p3.goto(base)
  await p3.getByRole('button', { name: 'Open your drive with its recovery password' }).click()
  await signInByEmail(p3)
  await p3.fill('input[placeholder^="drive\'s wallet address"]', ethers.Wallet.createRandom().address)
  await p3.fill('.lost-wallet input[type=password]', PW2)
  await p3.getByRole('button', { name: 'Open drive' }).click()
  const noneErr = await p3.locator('.lost-wallet .error-text').textContent({ timeout: 2 * 60_000 })
  check('address without a drive: clear error', /No drive of this address/.test(noneErr), noneErr)
  await none.close()

  // ── a second drive; then the email alone stops its cost (D55)
  {
    const { context, page } = await openWithWallet()
    await page.goto(base)
    await connectExtension(page)
    await createDrive(page)
    await page.getByRole('button', { name: 'New folder', exact: true }).waitFor({ timeout: 5 * 60_000 })
    masterKeyHex2 = await page.evaluate((a) => localStorage.getItem('0gdrive:masterkey:' + a.toLowerCase()), wallet.address)
    await page.setInputFiles('.dropzone input[type=file]', [{ name: 'second.txt', mimeType: 'text/plain', buffer: Buffer.from('second drive ' + Date.now()) }])
    await page.locator('table .fname-btn', { hasText: 'second.txt' }).waitFor({ timeout: 8 * 60_000 })
    await context.close()
  }
  const em = await browser.newContext({ viewport: { width: 390, height: 844 } })
  await mockAccountService(em)
  await onlyThisRun(em)
  const p4 = await em.newPage()
  p4.on('pageerror', (e) => errors.push(`email-only pageerror: ${e.message}`))
  await p4.goto(base)
  await p4.getByRole('button', { name: 'Open your drive with its recovery password' }).click()
  await signInByEmail(p4)
  const link = p4.getByRole('button', { name: 'Delete everything in this account' })
  await link.waitFor({ timeout: 60_000 })
  const panel390 = await p4.evaluate(() => {
    const panel = document.querySelector('.lost-wallet').getBoundingClientRect()
    return { inside: panel.left >= -0.5 && panel.right <= 390.5, scroll: document.documentElement.scrollWidth - window.innerWidth }
  })
  check('390 px: the lost-wallet panel with “Delete everything in this account” fits, no sideways scroll', panel390.inside && panel390.scroll <= 0, JSON.stringify(panel390))
  const before2 = await runFiles(new RelayerClient(V2_TESTNET), deriveStorageKey(hexToBytes(masterKeyHex2)))
  await link.click()
  await p4.getByRole('dialog', { name: 'Delete everything in your account?' }).waitFor({ timeout: 2 * 60_000 })
  const dialog390 = await p4.evaluate(() => {
    const d = document.querySelector('.ask-modal').getBoundingClientRect()
    const b = [...document.querySelectorAll('.ask-modal .btn')].map((e) => Math.round(e.getBoundingClientRect().height))
    return { inside: d.left >= -0.5 && d.right <= 390.5, buttons: b, scroll: document.documentElement.scrollWidth - window.innerWidth }
  })
  check('390 px: the typed dialog fits, its buttons 44 px tall', dialog390.inside && dialog390.buttons.every((h) => h >= 44) && dialog390.scroll <= 0, JSON.stringify(dialog390))
  const asked2 = await confirmDeleteEverything(p4)
  await p4.locator('.lost-emptied').waitFor({ timeout: 5 * 60_000 })
  const said2 = await p4.locator('.lost-emptied').textContent()
  const gone2 = await allGone(before2.map((f) => f.dataHash.replace(/^0x/, "")), deriveStorageKey(hexToBytes(masterKeyHex2)))
  check('the email alone (no wallet, no password): “Delete everything in this account” deletes every file the account stores',
    asked2.refused && asked2.count === before2.length && before2.length > 0 && /Deleted all \d+ files/.test(said2 ?? '') && gone2,
    JSON.stringify({ ...asked2, message: undefined, listed: before2.length, said2, gone: gone2 }))
  await em.close()
} catch (err) {
  check('run completed', false, err.message.split('\n')[0])
} finally {
  console.log(`wallet prompts: ${prompts.tx} transactions, ${prompts.sign} signatures`)
  if (errors.length) console.log('page errors:\n  ' + errors.join('\n  '))
  const pass = results.filter((r) => r.ok).length
  console.log(`${pass}/${results.length} checks passed`)
  process.exitCode = pass === results.length && errors.length === 0 ? 0 : 1
  await browser.close()
  for (const hex of [masterKeyHex, masterKeyHex2].filter(Boolean)) {
    // stop paying for what's left of the test drives
    const account = deriveStorageKey(hexToBytes(hex))
    const relayer = new RelayerClient(V2_TESTNET)
    const files = await runFiles(relayer, account)
    for (const f of files) await relayer.delete(account, f.dataHash).catch(() => undefined)
    step(`deleted ${files.length} files left`)
  }
  await revokeTestKeys()
}
