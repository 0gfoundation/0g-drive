// The test account at the 0G account service (Storage v0.2.0): the funded
// account the test suites store in, and a management key that registers
// each run's storage keys in it and revokes them after.
//
//   node scripts/v2-account.mjs start <email>          mails a sign-in code
//   node scripts/v2-account.mjs verify <email> <code>  signs in, makes the
//       management key and writes ZG_ACCOUNT_MGMT_KEY, ZG_ACCOUNT_ID and
//       ZG_ACCOUNT_PRINCIPAL to .env (the key is never printed)
//   node scripts/v2-account.mjs status                 the account's standing:
//       serve, or stop and why (e.g. not funded yet)
//
// Use an address of its own (not your own drive's): the suites make and
// delete drives in this account. On the testnet, 0G funds it: send them the
// account id that verify prints.
import { readFileSync, appendFileSync, writeFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ethers } from 'ethers'
import { AccountService, V2_TESTNET } from '../core/dist/index.js'
import { registerTestKey, standing } from './lib/account.mjs'

const envPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', '.env')
const [cmd, ...args] = process.argv.slice(2)
const service = new AccountService(V2_TESTNET.accountService)

if (cmd === 'start') {
  const [email] = args
  if (!email) throw new Error('usage: start <email>')
  await service.emailStart(email)
  console.log(`A code is on its way to ${email}. Then: node scripts/v2-account.mjs verify ${email} <code>`)
} else if (cmd === 'verify') {
  const [email, code] = args
  if (!email || !code) throw new Error('usage: verify <email> <code>')
  const { session } = await service.emailVerify(email, code)
  const signedIn = service.with(session)
  const personal = await signedIn.personalAccount()
  const made = await signedIn.call('POST', `/v1/accounts/${personal.id}/keys`, {
    type: 'bearer',
    purpose: 'mgmt',
    principal_id: personal.principal_id,
    name: '0gdrive-tests',
    scopes: ['keys:create', 'keys:read', 'keys:manage'],
    expires_at: 0,
  })
  const env = readFileSync(envPath, 'utf8').replace(/^ZG_ACCOUNT_(MGMT_KEY|ID|PRINCIPAL)=.*\n?/gm, '')
  writeFileSync(envPath, env.endsWith('\n') || env === '' ? env : env + '\n')
  appendFileSync(envPath, `ZG_ACCOUNT_MGMT_KEY=${made.token}\nZG_ACCOUNT_ID=${personal.id}\nZG_ACCOUNT_PRINCIPAL=${personal.principal_id}\n`)
  console.log(`Saved a management key for account ${personal.id} to .env.`)
  console.log(`Have 0G fund this account id: ${personal.id}`)
} else if (cmd === 'status') {
  // a throwaway key: an address is registered once, ever
  const key = ethers.Wallet.createRandom()
  const { revoke } = await registerTestKey(key, '0gdrive-status')
  try {
    const s = await standing(key)
    console.log(`account ${s.accountId}: ${s.verdict}${s.reason ? ` (${s.reason})` : ''}`)
  } finally {
    await revoke()
  }
} else {
  console.log('usage: start <email> | verify <email> <code> | status')
}
