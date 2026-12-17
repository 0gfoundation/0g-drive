// One drive per wallet and account (D56), in headless Chromium with an
// injected wallet: a device that holds a drive key left from an earlier
// setup (registered in the account, with no drive of its own) while the
// account holds the wallet's drive is offered Restore, never "Finish setup",
// and stores nothing; restored, it shows the drive's files. Share links
// carry a read grant and how long they work (1 day by default; 390 px: the
// dialog fits). Every file of the run is deleted and its keys revoked at
// the end.
//
//   node scripts/test-one-drive.mjs [http://localhost:5173]
import { chromium } from 'playwright'
import { ethers } from 'ethers'
import { answerAsks } from './lib/ask.mjs'
import { connectExtension } from './lib/connect.mjs'
import { RelayerClient, V2_TESTNET, deriveStorageKey, hexToBytes, bytesToHex, parseShareLink } from '../core/dist/index.js'
import { createDrive, mockAccountService, registerTestKey, revokeTestKeys, runFiles } from './lib/account.mjs'

const base = process.argv[2] ?? 'http://localhost:5173'
const t0 = Date.now()
const el = () => `[${((Date.now() - t0) / 1000).toFixed(0)}s]`
const step = (m) => console.log(`${el()} ${m}`)
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${el()} ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const provider = new ethers.JsonRpcProvider(V2_TESTNET.rpc)
const wallet = ethers.Wallet.createRandom()
step(`fresh wallet ${wallet.address}`)

const prompts = { sign: 0 }
async function rpc(method, params) {
  switch (method) {
    case 'eth_requestAccounts':
    case 'eth_accounts':
      return [wallet.address]
    case 'eth_chainId':
      return '0x' + V2_TESTNET.chainId.toString(16)
    case 'net_version':
      return String(V2_TESTNET.chainId)
    case 'wallet_switchEthereumChain':
    case 'wallet_addEthereumChain':
      return null
    case 'personal_sign': {
      prompts.sign++
      const [data] = params
      return wallet.signMessage(ethers.isHexString(data) ? ethers.getBytes(data) : data)
    }
    default:
      return provider.send(method, params ?? [])
  }
}

const browser = await chromium.launch()
const errors = []
/** A page in its own context (a separate device: its own localStorage). */
async function device({ width = 1280, init } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 } })
  await mockAccountService(context)
  const page = await context.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  answerAsks(page)
  await page.exposeFunction('__eth', async (method, params) => {
    try {
      return { ok: await rpc(method, params) }
    } catch (e) {
      return { err: e.shortMessage ?? e.message }
    }
  })
  await page.addInitScript(() => {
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
  if (init) await page.addInitScript(init.fn, init.arg)
  return { context, page }
}

const row = (page, name) => page.locator('table tr', { has: page.locator('.fname-btn', { hasText: name }) })
const relayer = new RelayerClient(V2_TESTNET)
let masterKeyHex = null
const stale = { key: null, revoke: null }

try {
  // ── device 1: the drive, with a file ──
  const d1 = await device()
  await d1.page.goto(base)
  await connectExtension(d1.page)
  await createDrive(d1.page)
  await d1.page.getByRole('button', { name: 'New folder', exact: true }).waitFor({ timeout: 5 * 60_000 })
  masterKeyHex = await d1.page.evaluate((a) => localStorage.getItem('0gdrive:masterkey:' + a.toLowerCase()), wallet.address)
  await d1.page.setInputFiles('.dropzone input[type=file]', [{ name: 'harbor.txt', mimeType: 'text/plain', buffer: Buffer.from('boats at dawn\n') }])
  await row(d1.page, 'harbor.txt').waitFor({ timeout: 5 * 60_000 })
  await d1.page.locator('.queue-item', { hasText: 'in your drive' }).waitFor({ timeout: 5 * 60_000 })
  step('drive made on device 1, with harbor.txt')

  // ── share: a grant in the link, a day by default; 390 px fits ──
  await d1.page.setViewportSize({ width: 390, height: 844 })
  await row(d1.page, 'harbor.txt').getByRole('button', { name: 'Share' }).click()
  const select = d1.page.locator('.share-days select')
  await select.waitFor({ timeout: 10_000 })
  const fit = await d1.page.evaluate(() => {
    const m = document.querySelector('.modal').getBoundingClientRect()
    const s = document.querySelector('.share-days select').getBoundingClientRect()
    return { inside: m.left >= -0.5 && m.right <= 390.5 && s.right <= m.right + 0.5, scroll: document.documentElement.scrollWidth - window.innerWidth }
  })
  check('390 px: the share dialog and its "Link works for" choice fit', fit.inside && fit.scroll <= 0, JSON.stringify(fit))
  check('a share link works for 1 day unless chosen', (await select.inputValue()) === '1')
  await select.selectOption('7')
  await d1.page.getByRole('button', { name: 'Create link' }).click()
  const link = await d1.page.locator('.share-link-box input').inputValue({ timeout: 30_000 })
  await d1.page.getByRole('button', { name: 'Close' }).click()
  const payload = parseShareLink(new URL(link).hash)?.payload
  check('7 days chosen: the link carries a read grant ending in 7 days', payload?.g?.length === 152 && Math.abs(payload.x - Date.now() - 7 * 86_400_000) < 600_000,
    payload?.x ? new Date(payload.x).toISOString() : 'no expiry')
  // the link opened on a device with nothing: the file downloads
  const viewer = await device()
  await viewer.page.goto(link)
  const [dl] = await Promise.all([viewer.page.waitForEvent('download', { timeout: 2 * 60_000 }), viewer.page.getByRole('button', { name: 'Download file' }).click()])
  const got = await (await dl.createReadStream()).toArray().then((c) => Buffer.concat(c).toString())
  check('the link opens the file with nothing else: no wallet, no account', got === 'boats at dawn\n', JSON.stringify(got))
  await viewer.context.close()
  // a link made before private reads (no grant) says so
  const old = await device()
  const { g: _g, x: _x, ...before } = payload
  const oldLink = new URL(link)
  oldLink.hash = '#s=' + Buffer.from(JSON.stringify(before)).toString('base64url')
  await old.page.goto(oldLink.toString())
  await old.page.getByRole('button', { name: 'Download file' }).click()
  const said = await old.page.locator('.error-text').textContent({ timeout: 30_000 })
  check('a link made before 0G’s private reads says to ask for a new one', /made before 0G Storage made files private/.test(said ?? ''), said)
  await old.context.close()

  // ── device 2: a key left from an earlier setup, registered, with no drive of its own ──
  stale.key = crypto.getRandomValues(new Uint8Array(32))
  stale.revoke = (await registerTestKey(deriveStorageKey(stale.key), '0gdrive-test-stale')).revoke
  const roots0 = (await runFiles(relayer, deriveStorageKey(stale.key))).length
  const p0 = { ...prompts }
  const d2 = await device({
    init: { fn: ([a, k]) => localStorage.setItem('0gdrive:masterkey:' + a, k), arg: [wallet.address.toLowerCase(), bytesToHex(stale.key)] },
  })
  await d2.page.goto(base)
  await connectExtension(d2.page)
  const restore = d2.page.getByRole('button', { name: 'Restore my drive' })
  const finish = d2.page.getByRole('button', { name: 'Finish setup' })
  await restore.or(finish).first().waitFor({ timeout: 3 * 60_000 })
  const note = await d2.page.getByText('belongs to a different drive').count()
  check('a device with a key from an earlier setup is offered Restore, never "Finish setup"', (await finish.count()) === 0 && (await restore.count()) > 0 && note > 0)
  check('…and stores nothing, asks nothing', (await runFiles(relayer, deriveStorageKey(stale.key))).length === roots0 && prompts.sign === p0.sign)
  await restore.first().click()
  await row(d2.page, 'harbor.txt').waitFor({ timeout: 3 * 60_000 })
  const now = await d2.page.evaluate((a) => localStorage.getItem('0gdrive:masterkey:' + a.toLowerCase()), wallet.address)
  check('restored: the drive’s files, and the drive’s key on the device', now === masterKeyHex)
  await d2.context.close()
  await d1.context.close()
} catch (err) {
  check('run completed', false, err.message.split('\n')[0])
} finally {
  if (masterKeyHex) {
    const account = deriveStorageKey(hexToBytes(masterKeyHex))
    const files = await runFiles(relayer, account)
    for (const f of files) await relayer.delete(account, f.dataHash).catch(() => undefined)
    step(`deleted the run's ${files.length} files`)
  }
  await stale.revoke?.()
  await revokeTestKeys()
  await browser.close()
}

if (errors.length) console.log(errors.join('\n'))
const failedN = results.filter((r) => !r.ok).length
console.log(`\n${results.length - failedN}/${results.length} checks passed`)
process.exit(failedN || errors.length ? 1 : 0)
