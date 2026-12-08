// Full in-browser test of the app (headless Chromium + dev server), with an
// injected EIP-1193 wallet backed by a FRESH key funded from .env's test
// wallet (the drive in the test account). Exercises the real UI end to
// end on 0G Storage V2 and counts wallet prompts:
//   create drive (sign-in, 3 signatures) → new folder → uploads (no
//   prompt) → smart search (Chinese queries) → organize suggestion → move →
//   reload from 0G → preview a file → trash and restore (no prompt). The
//   drive's files are deleted at the end.
//
//   node scripts/test-browser-e2e.mjs [http://localhost:5173]
import { chromium } from 'playwright'
import { answerAsks } from './lib/ask.mjs'
import { connectExtension } from './lib/connect.mjs'
import { ethers } from 'ethers'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getNetworkConfig, RelayerClient, V2_TESTNET, deriveStorageKey, hexToBytes } from '../core/dist/index.js'
import { refund } from './lib/refund.mjs'
import { createDrive, mockAccountService, revokeTestKeys, runFiles } from './lib/account.mjs'

const base = process.argv[2] ?? 'http://localhost:5173'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const funderKey = /^PRIVATE_KEY=(0x[0-9a-fA-F]{64})\s*$/m.exec(readFileSync(resolve(root, '.env'), 'utf8'))[1]
const network = getNetworkConfig('testnet', 'turbo')
const provider = new ethers.JsonRpcProvider(network.rpcUrl)
const t0 = Date.now()
const el = () => `[${((Date.now() - t0) / 1000).toFixed(0)}s]`
const step = (m) => console.log(`${el()} ${m}`)

// ── fresh funded wallet ──
const wallet = ethers.Wallet.createRandom().connect(provider)
const funder = new ethers.Wallet(funderKey, provider)
const FUNDING = ethers.parseEther('2')
await (await funder.sendTransaction({ to: wallet.address, value: FUNDING })).wait()
step(`fresh wallet ${wallet.address} funded with 2 0G`)

// ── injected wallet ──
const prompts = { tx: 0, sign: 0 }
async function rpc(method, params) {
  switch (method) {
    case 'eth_requestAccounts':
    case 'eth_accounts':
      return [wallet.address]
    case 'eth_chainId':
      return network.chainIdHex.toLowerCase()
    case 'net_version':
      return String(network.chainId)
    case 'wallet_switchEthereumChain':
    case 'wallet_addEthereumChain':
      return null
    case 'personal_sign': {
      prompts.sign++
      const [data] = params
      return wallet.signMessage(ethers.isHexString(data) ? ethers.getBytes(data) : data)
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
      return sent.hash
    }
    default:
      return provider.send(method, params ?? [])
  }
}

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
await mockAccountService(page)
const errors = []
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
const consoleTail = []
page.on('console', (m) => {
  consoleTail.push(`${m.type()}: ${m.text().slice(0, 200)}`)
  if (consoleTail.length > 40) consoleTail.shift()
})
page.on('worker', (w) => w.on('console', (m) => {
  consoleTail.push(`worker ${m.type()}: ${m.text().slice(0, 200)}`)
  if (consoleTail.length > 40) consoleTail.shift()
}))
answerAsks(page, (q) => (q.title === 'New folder' ? 'Recipes' : true))
await page.exposeFunction('__eth', async (method, params) => {
  try {
    return { ok: await rpc(method, params) }
  } catch (e) {
    return { err: e.shortMessage ?? e.message }
  }
})
await page.addInitScript(() => {
  const listeners = {}
  window.ethereum = {
    isMetaMask: true,
    async request({ method, params }) {
      const r = await window.__eth(method, params)
      if (r.err) throw Object.assign(new Error(r.err), { code: -32000 })
      return r.ok
    },
    on(ev, fn) {
      ;(listeners[ev] ??= []).push(fn)
    },
    removeListener() {},
  }
})

const IMG = 'https://huggingface.co/datasets/Xenova/transformers.js-docs/resolve/main/'
const fetchBuf = async (u) => Buffer.from(await (await fetch(u)).arrayBuffer())
function makePdf(text) {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const off = []
  objs.forEach((o, i) => {
    off.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const x = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + off.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`
  return Buffer.from(out)
}

/** Upload and wait until listed; the wallet prompts it caused (V2: none). */
/** Stop paying for the drive: delete every file of its storage account. */
async function deleteDriveFiles(keyHex) {
  if (!keyHex) return
  const account = deriveStorageKey(hexToBytes(keyHex))
  const relayer = new RelayerClient(V2_TESTNET)
  const files = await runFiles(relayer, account)
  for (const f of files) await relayer.delete(account, f.dataHash).catch(() => undefined)
  step(`deleted the drive's ${files.length} files`)
}

async function uploadAndWait(files) {
  const before = prompts.tx + prompts.sign
  const queued = await page.$$eval('.queue-item', (els) => els.length)
  const inputState = await page.$eval('.dropzone input[type=file]', (el) => ({ disabled: el.disabled, cls: el.closest('.dropzone').className }))
  step(`upload ${files.map((f) => f.name).join(', ')} — input ${JSON.stringify(inputState)}`)
  await page.setInputFiles('.dropzone input[type=file]', files)
  await page.waitForTimeout(3000)
  step(`queue items: ${queued} → ${await page.$$eval('.queue-item', (els) => els.length)}`)
  await page.waitForFunction(
    (names) => {
      const rows = [...document.querySelectorAll('.queue-item')]
      return names.every((n) => rows.some((r) => r.textContent.includes(n) && (/in your drive/.test(r.textContent) || r.classList.contains('q-error'))))
    },
    files.map((f) => f.name),
    { timeout: 8 * 60_000, polling: 1000 }
  )
  const failed = await page.$$eval('.queue-item', (rows) => rows.filter((r) => r.classList.contains('q-error')).map((r) => r.textContent))
  if (failed.length) throw new Error(`upload failed: ${failed.join(' | ')}`)
  // "in your drive" shows before the list reloads — wait for it
  for (const f of files) await page.locator('table .fname-btn', { hasText: f.name }).waitFor({ timeout: 3 * 60_000 })
  return prompts.tx + prompts.sign - before
}

const results = []
let masterKeyHex = null
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${el()} ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

try {
  await page.goto(base)
  await connectExtension(page)
  await createDrive(page)
  await page.getByRole('button', { name: 'New folder', exact: true }).waitFor({ timeout: 5 * 60_000 })
  check('drive created: 3 signatures, no transaction', prompts.sign === 3 && prompts.tx === 0, JSON.stringify(prompts))
  masterKeyHex = await page.evaluate((a) => localStorage.getItem('0gdrive:masterkey:' + a.toLowerCase()), wallet.address)

  let asked = prompts.tx + prompts.sign
  await page.getByRole('button', { name: 'New folder', exact: true }).click()
  await page.locator('.sidebar .tree-name', { hasText: 'Recipes' }).waitFor({ timeout: 10 * 60_000 })
  check('folder created with no wallet prompt', prompts.tx + prompts.sign === asked)

  await page.locator('.sidebar .tree-name', { hasText: 'Recipes' }).click()
  await page.locator('.breadcrumb', { hasText: 'Recipes' }).waitFor()
  const n1 = await uploadAndWait([
    { name: 'pancakes.md', mimeType: 'text/markdown', buffer: Buffer.from('Fluffy pancakes: 200g flour, 2 eggs, 300ml milk, butter for the pan. Whisk and rest 20 minutes before cooking.') },
    { name: 'ramen.txt', mimeType: 'text/plain', buffer: Buffer.from('拉面做法:猪骨熬汤八小时,加入酱油和味醂调味,面条煮两分钟,配叉烧和溏心蛋。') },
  ])
  check('2 files into Recipes with no wallet prompt', n1 === 0, `${n1} prompt(s)`)

  await page.locator('.sidebar .nav-item', { hasText: 'My Drive' }).click()
  const n2 = await uploadAndWait([
    { name: 'IMG_0001.jpg', mimeType: 'image/jpeg', buffer: await fetchBuf(IMG + 'cats.jpg') },
    { name: 'lease-2026.pdf', mimeType: 'application/pdf', buffer: makePdf('Residential Lease Agreement between Landlord and Tenant. Monthly rent 1450 EUR. Notice period sixty days.') },
    { name: 'carbonara.md', mimeType: 'text/markdown', buffer: Buffer.from('Spaghetti carbonara: 200g spaghetti, guanciale, 2 eggs, pecorino romano, black pepper. Boil the pasta in salted water.') },
  ])
  check('3 files (photo, PDF, text) with no wallet prompt', n2 === 0, `${n2} prompt(s)`)
  const thumbs = await page.$$eval('table .fthumb', (els) => els.length)
  check('photo thumbnail shown in list', thumbs >= 1, `${thumbs} thumbnail(s)`)
  const indexed = await page.evaluate(() => document.querySelector('.ai-bar')?.textContent ?? '')
  check('every upload got a search entry (no "Index older files" prompt)', !/older file/.test(indexed), JSON.stringify(indexed))

  const search = async (q) => {
    await page.fill('input[aria-label="Search your drive"]', q)
    await page.waitForFunction(
      (q) => document.querySelector('.files h2')?.textContent?.includes(`“${q}”`) && !document.querySelector('.searchbox-status'),
      q,
      { timeout: 5 * 60_000 }
    )
    return page.$$eval('.result .fname-btn', (els) => els.map((e) => e.textContent))
  }
  let r = await search('猫')
  check('search "猫" finds the cat photo (named IMG_0001.jpg)', r[0] === 'IMG_0001.jpg', JSON.stringify(r))
  r = await search('租房合同')
  check('search "租房合同" finds the English lease PDF', r[0] === 'lease-2026.pdf', JSON.stringify(r))
  r = await search('noodle soup')
  check('search "noodle soup" finds the Chinese ramen note in Recipes', r[0] === 'ramen.txt', JSON.stringify(r))
  await page.fill('input[aria-label="Search your drive"]', '')
  await page.locator('.files h2', { hasText: 'My drive' }).waitFor()

  await page.getByRole('button', { name: 'Suggest organization' }).click()
  await page.locator('.suggest').waitFor({ timeout: 120_000 })
  const sugg = await page.$$eval('.suggest-list li', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()))
  const want = sugg.some((s) => s.includes('carbonara.md') && s.includes('Recipes'))
  const noise = sugg.filter((s) => !s.includes('carbonara.md'))
  check('suggests carbonara.md → Recipes, nothing else', want && noise.length === 0, JSON.stringify(sugg))

  if (want) {
    asked = prompts.tx + prompts.sign
    // apply only the expected suggestion
    for (const li of await page.$$('.suggest-list li')) {
      if (!(await li.textContent()).includes('carbonara.md')) await (await li.$('input')).uncheck()
    }
    await page.locator('.suggest-actions button').click()
    await page.locator('.activity li', { hasText: 'Moved 1 file' }).waitFor({ timeout: 10 * 60_000 })
    check('move applied with no wallet prompt', prompts.tx + prompts.sign === asked, `${prompts.tx + prompts.sign - asked} prompt(s)`)
  }

  // a fresh load from 0G: the drive's latest root and listings
  await page.reload() // reconnects by itself
  await page.locator('.sidebar .tree-name', { hasText: 'Recipes' }).waitFor({ timeout: 5 * 60_000 })
  await page.locator('.sidebar .tree-name', { hasText: 'Recipes' }).click()
  await page.locator('table .fname-btn', { hasText: 'carbonara.md' }).waitFor({ timeout: 5 * 60_000 })
  const inRecipes = await page.$$eval('table .fname-btn', (els) => els.map((e) => e.textContent).sort())
  const recipesBar = await page.evaluate(() => document.querySelector('.ai-bar')?.textContent ?? '')
  check('Recipes files (first upload, during model download) got search entries', !/older file/.test(recipesBar), JSON.stringify(recipesBar))
  check('after reload, Recipes holds pancakes + ramen + carbonara', JSON.stringify(inRecipes) === JSON.stringify(['carbonara.md', 'pancakes.md', 'ramen.txt']), JSON.stringify(inRecipes))

  await page.locator('table .fname-btn', { hasText: 'carbonara.md' }).click()
  // Markdown: shown formatted, in a sandboxed frame (MarkdownPreview.tsx)
  const mdFrame = page.locator('.preview-modal iframe.preview-md')
  await mdFrame.waitFor({ timeout: 5 * 60_000 })
  const text = await (await (await mdFrame.elementHandle()).contentFrame()).evaluate(() => document.body.textContent.trim())
  check('preview downloads + decrypts the moved file', text.startsWith('Spaghetti carbonara'), JSON.stringify(text.slice(0, 40)))
  await page.keyboard.press('Escape')

  // trash and restore through the UI, no wallet prompt either
  const row = (name) => page.locator('table tr', { has: page.locator('.fname-btn', { hasText: name }) })
  asked = prompts.tx + prompts.sign
  await row('carbonara.md').getByRole('button', { name: 'Move to trash' }).click()
  await page.locator('.activity li', { hasText: 'carbonara.md moved to trash' }).waitFor({ timeout: 10 * 60_000 })
  const trashAsked = prompts.tx + prompts.sign - asked
  await page.locator('[data-guide="trash"]').click()
  await row('carbonara.md').waitFor({ timeout: 2 * 60_000 })
  asked = prompts.tx + prompts.sign
  await row('carbonara.md').getByRole('button', { name: 'Restore' }).click()
  await page.locator('.activity li', { hasText: 'carbonara.md restored' }).waitFor({ timeout: 10 * 60_000 })
  check('move to trash and restore: no wallet prompt', trashAsked === 0 && prompts.tx + prompts.sign === asked, `${trashAsked} + ${prompts.tx + prompts.sign - asked} prompt(s)`)
} catch (err) {
  check('run completed', false, err.message.split('\n')[0])
  const q = await page.$$eval('.queue-item', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' '))).catch(() => [])
  const a = await page.$$eval('.activity li', (els) => els.slice(0, 15).map((e) => e.textContent)).catch(() => [])
  console.log('queue:\n  ' + q.join('\n  '))
  console.log('activity:\n  ' + a.join('\n  '))
  console.log('console tail:\n  ' + consoleTail.join('\n  '))
} finally {
  const act = await page.$$eval('.activity li', (els) => els.map((e) => e.textContent).reverse()).catch(() => [])
  console.log('\nactivity log:\n  ' + act.join('\n  '))
  const spent = ethers.formatEther(FUNDING - (await provider.getBalance(wallet.address)))
  console.log(`\nwallet prompts: ${prompts.tx} transactions, ${prompts.sign} signatures; spent ${spent} 0G`)
  if (errors.length) console.log('page errors:\n  ' + errors.join('\n  '))
  const pass = results.filter((r) => r.ok).length
  console.log(`${pass}/${results.length} checks passed`)
  process.exitCode = pass === results.length && errors.length === 0 ? 0 : 1
  await browser.close()
  await deleteDriveFiles(masterKeyHex)
  await revokeTestKeys()
  await refund(wallet, funder.address)
}
