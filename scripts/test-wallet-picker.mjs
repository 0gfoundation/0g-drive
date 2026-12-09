// Wallet picker (EIP-6963) and the signature safety net, in the browser
// (headless Chromium + dev server). Wallets are mocks backed by fresh,
// unfunded keys, so this spends nothing:
//   two announced wallets → "Choose a wallet" lists both; the chosen one
//   connects and the other gets no request; after a reload it's listed
//   first as "Last used"; Escape dismisses with no request; phone width
//   one wallet that only sets window.ethereum → connects with no picker
//   a wallet that signs with a random nonce → drive setup refused after 2
//   signatures, before the first root (no transaction), and no drive opens
//   a wallet that returns a non-ECDSA (smart-account) signature → refused
//   after 1 signature
//   both are offered a recovery-password setup: the random-nonce wallet
//   signs the binding and its drive is created; the non-ECDSA one (an
//   address with no contract: an undeployed smart account) is refused
//   before the first root; the offer fits 390 px
//   a wallet with no 0G creates its drive: setup sends no transaction
// The drives it creates are stored in the test account (scripts/v2-account.mjs,
// through the sign-in stand-in) and deleted at the end.
//
//   node scripts/test-wallet-picker.mjs [http://localhost:5173]
import { chromium } from 'playwright'
import { connectExtension } from './lib/connect.mjs'
import { ethers } from 'ethers'
import { secp256k1 } from '@noble/curves/secp256k1'
import { RelayerClient, V2_TESTNET, deriveStorageKey, getNetworkConfig, hexToBytes } from '../core/dist/index.js'
import { createDrive, mockAccountService, revokeTestKeys, runFiles } from './lib/account.mjs'

const base = process.argv[2] ?? 'http://localhost:5173'
const network = getNetworkConfig('testnet', 'turbo')
const provider = new ethers.JsonRpcProvider(network.rpcUrl)
const t0 = Date.now()
const el = () => `[${((Date.now() - t0) / 1000).toFixed(0)}s]`

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${el()} ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const ICON = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#f80"/></svg>').toString('base64')

/** sign: 'ok' (RFC 6979), 'random' (random nonce), 'contract' (not ECDSA); balance: what the wallet reports holding (the chain still sees none) */
function mockWallet(name, rdns, sign = 'ok', balance = null) {
  // two accounts: wallet_requestPermissions stands for the user picking the other one
  const keys = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom()]
  let current = 0
  let connected = false
  const calls = []
  const personalSign = async (data) => {
    const msg = ethers.isHexString(data) ? ethers.getBytes(data) : data
    const key = keys[current]
    if (sign === 'ok') return key.signMessage(msg)
    if (sign === 'contract') return '0x' + 'ab'.repeat(300)
    const sig = secp256k1.sign(ethers.getBytes(ethers.hashMessage(msg)), ethers.getBytes(key.privateKey), { extraEntropy: true })
    return ethers.Signature.from({ r: ethers.toBeHex(sig.r, 32), s: ethers.toBeHex(sig.s, 32), v: 27 + sig.recovery }).serialized
  }
  const handle = async (method, params) => {
    calls.push(method)
    switch (method) {
      case 'eth_requestAccounts':
        connected = true
        return [keys[current].address]
      case 'eth_accounts':
        return connected ? [keys[current].address] : []
      case 'wallet_requestPermissions':
        current = connected ? 1 - current : current
        connected = true
        return [{ parentCapability: 'eth_accounts' }]
      case 'wallet_revokePermissions':
        connected = false
        return null
      case 'eth_chainId':
        return network.chainIdHex.toLowerCase()
      case 'net_version':
        return String(network.chainId)
      case 'personal_sign':
        return personalSign(params[0])
      case 'eth_getBalance':
        return balance === null ? provider.send(method, params) : ethers.toBeHex(balance)
      case 'eth_sendTransaction':
        throw new Error('test wallet has no funds')
      default:
        return provider.send(method, params ?? [])
    }
  }
  return {
    name, rdns, calls, handle,
    count: (m) => calls.filter((c) => c === m).length,
    address: () => keys[current].address,
    use: (i) => { current = i; connected = true },
    drop: () => { connected = false },
  }
}

const browser = await chromium.launch()
const relayer = new RelayerClient(V2_TESTNET)
/** drive keys of the drives this run created: their files are deleted at the end */
const drives = []
const keep = async (page, address) => {
  const hex = await page.evaluate((a) => localStorage.getItem('0gdrive:masterkey:' + a.toLowerCase()), address)
  if (hex) drives.push(hex)
}
/** Delete the drives kept so far: one drive per account (D48), so the next wallet's can be made. */
const discard = async () => {
  for (const hex of drives.splice(0)) {
    const key = deriveStorageKey(hexToBytes(hex))
    const files = await runFiles(relayer, key)
    for (const f of files) await relayer.delete(key, f.dataHash).catch(() => undefined)
  }
}
const errors = []

/** A page with these wallets: all announced via EIP-6963, unless `announce` is false (then only window.ethereum = the first). */
async function open(wallets, { announce = true, viewport = { width: 1280, height: 900 } } = {}) {
  const context = await browser.newContext({ viewport })
  await mockAccountService(context)
  const page = await context.newPage()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  await page.exposeFunction('__wallet', async (i, method, params) => {
    try {
      return { ok: await wallets[i].handle(method, params) }
    } catch (e) {
      return { err: e.shortMessage ?? e.message }
    }
  })
  const infos = wallets.map((w, i) => ({ uuid: `uuid-${i}`, name: w.name, rdns: w.rdns, icon: i === 0 ? ICON : '' }))
  await context.addInitScript(({ infos, announce }) => {
    const providers = infos.map((_, i) => ({
      async request({ method, params }) {
        const r = await window.__wallet(i, method, params)
        if (r.err) throw Object.assign(new Error(r.err), { code: -32000 })
        return r.ok
      },
      on(ev, h) {
        ;((window.__handlers ??= {})[`${i}:${ev}`] ??= []).push(h)
      },
      removeListener(ev, h) {
        const list = window.__handlers?.[`${i}:${ev}`] ?? []
        list.splice(list.indexOf(h), 1)
      },
    }))
    // the test makes a wallet fire an event, as when the user acts in it
    window.__emit = (i, ev, arg) => (window.__handlers?.[`${i}:${ev}`] ?? []).forEach((h) => h(arg))
    window.ethereum = providers[0]
    if (!announce) return
    const fire = () =>
      infos.forEach((info, i) =>
        window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider: providers[i] }) }))
      )
    window.addEventListener('eip6963:requestProvider', fire)
    fire()
  }, { infos, announce })
  return { context, page }
}

// the browser's wallets (WalletConnect, when the page offers it, is listed after them: test-walletconnect.mjs)
const pickerNames = (page) =>
  page.$$eval('.wallet-picker .wallet-name', (els) => els.map((e) => e.textContent).filter((n) => !n.startsWith('WalletConnect')))

try {
  // ── two wallets: picker ──
  const alpha = mockWallet('Alpha Wallet', 'com.example.alpha')
  const beta = mockWallet('Beta Wallet', 'com.example.beta')
  {
    const { context, page } = await open([alpha, beta])
    await page.goto(base)
    await page.getByRole('button', { name: 'Connect wallet' }).click()
    await page.locator('.wallet-picker').waitFor()
    const names = await pickerNames(page)
    const icons = await page.$$eval('.wallet-picker .wallet-option img', (els) => els.length)
    check('two wallets: picker lists both, with the announced icon', names.length === 2 && names.includes('Alpha Wallet') && names.includes('Beta Wallet') && icons === 1, JSON.stringify({ names, icons }))

    await page.keyboard.press('Escape')
    await page.locator('.wallet-picker').waitFor({ state: 'detached' })
    check('Escape dismisses it, no wallet asked to connect',
      alpha.count('eth_requestAccounts') === 0 && beta.count('eth_requestAccounts') === 0)

    await page.getByRole('button', { name: 'Connect wallet' }).click()
    await page.getByRole('button', { name: /Beta Wallet/ }).click()
    await page.getByRole('button', { name: 'Email me a code' }).waitFor({ timeout: 120_000 })
    check('the chosen wallet connects; the other gets no request',
      beta.count('eth_requestAccounts') === 1 && alpha.calls.length === 0, JSON.stringify({ alpha: alpha.calls.length, beta: beta.calls.length }))

    await page.reload()
    await page.getByRole('button', { name: 'Email me a code' }).waitFor({ timeout: 120_000 })
    check('after a reload, the last-used wallet reconnects by itself, without a prompt',
      beta.count('eth_requestAccounts') === 1 && alpha.count('eth_requestAccounts') === 0,
      JSON.stringify({ beta: beta.calls.slice(-4) }))
    await page.getByRole('button', { name: 'Wallet menu' }).click()
    await page.getByRole('menuitem', { name: 'Switch wallet or account' }).click()
    await page.locator('.wallet-picker').waitFor()
    const first = await page.$eval('.wallet-picker .wallet-option', (e) => e.textContent)
    check('Switch wallet: the picker opens, the last-used wallet first and marked', first === 'Beta WalletLast used', JSON.stringify(first))
    await page.keyboard.press('Escape')
    await context.close()
  }

  // ── switching accounts and disconnecting ──
  {
    const w = mockWallet('Gamma Wallet', 'com.example.gamma')
    const { context, page } = await open([w])
    const shown = () => page.locator('.address').getAttribute('title')
    const emit = (addr) => page.evaluate((a) => window.__emit(0, 'accountsChanged', a ? [a] : []), addr).catch(() => {})
    const onAccount = (addr) =>
      page.waitForFunction((a) => document.querySelector('.address')?.getAttribute('title') === a, addr, { timeout: 120_000 })
    await page.goto(base)
    await connectExtension(page)
    await page.getByRole('button', { name: 'Email me a code' }).waitFor({ timeout: 120_000 })
    const A = w.address()

    // wallets also announce the account on connect: the same one changes nothing
    await page.evaluate(() => (window.__marker = 1))
    await emit(A)
    await page.waitForTimeout(1500)
    check('the same account announced again: nothing happens', await page.evaluate(() => window.__marker === 1))

    // the user picks another account in the wallet
    w.use(1)
    const B = w.address()
    await emit(B)
    await onAccount(B)
    await page.getByRole('button', { name: 'Email me a code' }).waitFor({ timeout: 120_000 })
    check('another account in the wallet: the app starts over in it, nothing of the first left',
      (await page.evaluate(() => window.__marker)) === undefined && (await shown()) === B)

    // the menu at phone width
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('button', { name: 'Wallet menu' }).click()
    const menu = await page.evaluate(() => {
      const m = document.querySelector('.wallet-menu').getBoundingClientRect()
      const items = [...document.querySelectorAll('.wallet-menu [role=menuitem]')].map((b) => Math.round(b.getBoundingClientRect().height))
      const btn = document.querySelector('.wallet-menu-btn').getBoundingClientRect()
      return { left: Math.round(m.left), right: Math.round(m.right), items, btn: Math.round(btn.width), overflow: document.documentElement.scrollWidth - innerWidth }
    })
    await page.keyboard.press('Escape')
    const closed = (await page.locator('.wallet-menu').count()) === 0
    check('phone: wallet menu inside the screen, with the theme switch, ≥44 px items, Escape closes it',
      menu.left >= 0 && menu.right <= 390 && menu.overflow <= 0 && menu.items.length === 3 && menu.items.every((h) => h >= 44) && menu.btn >= 30 && closed,
      JSON.stringify({ ...menu, closed }))
    await page.setViewportSize({ width: 1280, height: 900 })

    // Switch wallet or account: the wallet shows its accounts (here: picks A)
    await page.getByRole('button', { name: 'Wallet menu' }).click()
    await connectExtension(page, page.getByRole('menuitem', { name: 'Switch wallet or account' }))
    await onAccount(A)
    await page.getByRole('button', { name: 'Email me a code' }).waitFor({ timeout: 120_000 })
    check('Switch wallet or account: asks the wallet, then the app reloads into the chosen account',
      w.count('wallet_requestPermissions') === 1 && (await shown()) === A)

    // Disconnect, and stay disconnected across a reload
    await page.getByRole('button', { name: 'Wallet menu' }).click()
    await page.getByRole('menuitem', { name: 'Disconnect' }).click()
    await page.getByRole('button', { name: 'Connect wallet' }).waitFor({ timeout: 60_000 })
    await page.reload()
    await page.getByRole('button', { name: 'Connect wallet' }).waitFor({ timeout: 60_000 })
    check('Disconnect: back to the start screen, and a reload stays disconnected',
      w.count('wallet_revokePermissions') === 1 && (await page.locator('.address').count()) === 0)
    await connectExtension(page)
    await page.getByRole('button', { name: 'Email me a code' }).waitFor({ timeout: 120_000 })
    await page.reload()
    await page.getByRole('button', { name: 'Email me a code' }).waitFor({ timeout: 120_000 })
    check('connecting again: the next reload reconnects by itself', (await shown()) === A)

    // the wallet disconnects the site itself
    w.drop()
    await emit(null)
    await page.getByRole('button', { name: 'Connect wallet' }).waitFor({ timeout: 60_000 })
    check('the wallet drops the site: back to the start screen', (await page.locator('.address').count()) === 0)
    await context.close()
  }

  // ── keeping connections warm while idle ──
  {
    const w = mockWallet('Delta Wallet', 'com.example.delta')
    const { context, page } = await open([w])
    const rpc = []
    page.on('request', (r) => r.url().startsWith('https://evmrpc-testnet.0g.ai') && rpc.push(r.postData() ?? ''))
    await page.goto(base)
    const preconnected = await page.evaluate(() =>
      [...document.querySelectorAll('link[rel=preconnect]')].some((l) => l.href.startsWith('https://evmrpc-testnet.0g.ai')))
    await connectExtension(page)
    await page.getByRole('button', { name: 'Email me a code' }).waitFor({ timeout: 120_000 })
    await page.waitForTimeout(5000) // let the connect traffic settle
    const pings = () => ({ wallet: w.count('eth_blockNumber'), app: rpc.filter((b) => b.includes('eth_blockNumber')).length })
    const a = pings()
    await page.waitForTimeout(45_000)
    const b = pings()
    check('idle and visible: the app and the wallet are pinged about every 20 s (read-only), and the RPC is preconnected',
      preconnected && b.wallet - a.wallet >= 2 && b.app - a.app >= 2 && w.count('eth_sendTransaction') === 0,
      JSON.stringify({ preconnected, wallet: b.wallet - a.wallet, app: b.app - a.app }))
    // a background tab: no pings; back in front: one right away
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    const c = pings()
    await page.waitForTimeout(45_000)
    const d = pings()
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.waitForTimeout(2000)
    const e = pings()
    check('hidden: no pings; visible again: one right away',
      d.wallet === c.wallet && d.app === c.app && e.wallet > d.wallet && e.app > d.app,
      JSON.stringify({ hidden: { wallet: d.wallet - c.wallet, app: d.app - c.app }, back: { wallet: e.wallet - d.wallet, app: e.app - d.app } }))
    await context.close()
  }

  // ── phone width ──
  {
    const { context, page } = await open([alpha, beta], { viewport: { width: 390, height: 844 } })
    await page.goto(base)
    await page.getByRole('button', { name: 'Connect wallet' }).click()
    await page.locator('.wallet-picker').waitFor()
    await page.waitForTimeout(300)
    const m = await page.evaluate(() => {
      const sheet = document.querySelector('.wallet-picker').getBoundingClientRect()
      const opts = [...document.querySelectorAll('.wallet-picker .wallet-option')].map((b) => b.getBoundingClientRect())
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        sheet: { x: Math.round(sheet.x), width: Math.round(sheet.width), bottom: Math.round(sheet.bottom) },
        minHeight: Math.min(...opts.map((o) => Math.round(o.height))),
      }
    })
    check('phone: bottom sheet, full width, ≥44 px options, no overflow',
      m.overflow <= 0 && m.sheet.x === 0 && m.sheet.width === 390 && m.sheet.bottom === 844 && m.minHeight >= 44, JSON.stringify(m))
    await context.close()
  }

  // ── one wallet, not announced: no picker (with WalletConnect offered: it and the wallet) ──
  {
    const solo = mockWallet('Solo', 'com.example.solo')
    const { context, page } = await open([solo], { announce: false })
    await page.goto(base)
    await page.getByRole('button', { name: 'Connect wallet' }).click()
    const picker = await page.locator('.wallet-picker').waitFor({ timeout: 3000 }).then(() => true, () => false)
    const all = picker ? await page.$$eval('.wallet-picker .wallet-name', (els) => els.map((e) => e.textContent)) : []
    if (picker) await page.locator('.wallet-picker .wallet-option').first().click()
    await page.getByRole('button', { name: 'Email me a code' }).waitFor({ timeout: 120_000 })
    check(picker ? 'one wallet (window.ethereum only) + WalletConnect: the picker lists the wallet first' : 'one wallet (window.ethereum only): connects with no picker',
      (!picker || (all.length === 2 && all[0] === 'Browser wallet' && all[1].startsWith('WalletConnect'))) && solo.count('eth_requestAccounts') === 1,
      JSON.stringify(all))
    await context.close()
  }

  // ── safety net ──
  for (const [sign, name, wantSigs, pattern] of [
    ['random', 'a wallet that signs with a random nonce', 2, /different signature when asked to sign the same message twice/],
    ['contract', 'a smart-account (non-ECDSA) signature', 1, /isn’t a standard signature by your address/],
  ]) {
    const w = mockWallet('Odd Wallet', 'com.example.odd', sign, ethers.parseEther('1'))
    const { context, page } = await open([w])
    await page.goto(base)
    await connectExtension(page)
    // setup starts with the recovery signature: an unstable one stops it before the first root
    await createDrive(page)
    const err = page.getByText(pattern).first()
    await err.waitFor({ timeout: 60_000 })
    const text = await err.textContent()
    check(`${name}: drive setup refused before any transaction (${wantSigs} signature${wantSigs > 1 ? 's' : ''}), no drive opened`,
      w.count('personal_sign') === wantSigs && w.count('eth_sendTransaction') === 0 &&
        (await page.getByRole('button', { name: 'New folder', exact: true }).count()) === 0 &&
        (await page.getByRole('button', { name: /Create my drive|Finish setup/ }).count()) === 1,
      JSON.stringify({ sign: w.count('personal_sign'), tx: w.count('eth_sendTransaction'), text: text.slice(0, 120) }))

    // the password-only setup it offers: 1 more signature (the binding), then the first root;
    // a non-ECDSA signature from an address with no contract can't be checked, so no drive
    const form = page.locator('form.password-setup')
    await form.waitFor({ timeout: 10_000 })
    await form.locator('input').nth(0).fill('violet anchor tundra lemonade')
    await form.locator('input').nth(1).fill('violet anchor tundra lemonade')
    await form.getByRole('button', { name: 'Create with password' }).click()
    if (sign === 'random') {
      await page.getByRole('button', { name: 'New folder', exact: true }).waitFor({ timeout: 3 * 60_000 })
      await keep(page, w.address())
      check(`${name}: a recovery password is offered; with it, 1 more signature and the drive is created, no transaction`,
        w.count('personal_sign') === wantSigs + 1 && w.count('eth_sendTransaction') === 0,
        JSON.stringify({ sign: w.count('personal_sign'), tx: w.count('eth_sendTransaction') }))
    } else {
      const err2 = page.getByText(/can’t be checked on 0G/).first()
      await err2.waitFor({ timeout: 60_000 })
      check(`${name}: a recovery password is offered, but an undeployed smart account is refused before the first root`,
        w.count('personal_sign') === wantSigs + 1 && w.count('eth_sendTransaction') === 0 &&
          (await page.getByRole('button', { name: 'New folder', exact: true }).count()) === 0,
        JSON.stringify({ sign: w.count('personal_sign'), text: (await err2.textContent()).slice(0, 120) }))
    }
    await context.close()
    await discard()
  }

  // ── a wallet with no 0G: creates its drive (setup sends no transaction) ──
  {
    const w = mockWallet('Empty Wallet', 'com.example.empty')
    const { context, page } = await open([w])
    await page.goto(base)
    await connectExtension(page)
    await createDrive(page)
    await page.getByRole('button', { name: 'New folder', exact: true }).waitFor({ timeout: 3 * 60_000 })
    await keep(page, w.address())
    check('a wallet with no 0G creates its drive: 3 signatures, no transaction',
      w.count('personal_sign') === 3 && w.count('eth_sendTransaction') === 0,
      JSON.stringify({ sign: w.count('personal_sign'), tx: w.count('eth_sendTransaction') }))
    await context.close()
    await discard()
  }

  // ── phone: the password-only setup offer fits 390 px ──
  {
    const w = mockWallet('Odd Wallet', 'com.example.odd', 'random')
    const { context, page } = await open([w], { viewport: { width: 390, height: 844 } })
    await page.goto(base)
    await connectExtension(page)
    await createDrive(page)
    await page.locator('form.password-setup').waitFor({ timeout: 60_000 })
    const m = await page.evaluate(() => {
      const parts = [...document.querySelectorAll('form.password-setup input, form.password-setup button')].map((e) => e.getBoundingClientRect())
      return { right: Math.max(...parts.map((r) => r.right)), left: Math.min(...parts.map((r) => r.left)), minHeight: Math.min(...parts.map((r) => r.height)), scroll: document.scrollingElement.scrollWidth, width: window.innerWidth }
    })
    check('phone: the recovery-password setup fits 390 px, no horizontal scroll',
      m.left >= 0 && m.right <= m.width && m.scroll <= m.width, JSON.stringify(m))
    await context.close()
  }
} catch (e) {
  check('run completed', false, e.message.split('\n').slice(0, 12).join(' | '))
} finally {
  await browser.close()
  await discard()
  await revokeTestKeys()
}

if (errors.length) console.log(errors.join('\n'))
const passed = results.filter((r) => r.ok).length
console.log(`${passed}/${results.length} checks passed`)
process.exit(passed === results.length && errors.length === 0 ? 0 : 1)
