import { useEffect, useRef, useState } from 'react'
import { AccountServiceError } from '@0gdrive/core'
import { Icon } from './icons'
import { StorageSignInForm } from './StorageSignIn'
import { accountBalance, balanceWords, startTopUp, topUpPaid, type StorageSignIn } from './v2drive'

import { t } from './i18n'
/** what a top-up may be, in dollars (0G Pay's bounds) */
const MIN_USD = 0.5
const MAX_USD = 10_000
/** how often a top-up and then the account are read while waiting */
const POLL_MS = 3000
/** how long the drive waits on one top-up before it stops asking */
const WAIT_MS = 30 * 60_000
/** a balance Pay hasn't been read for yet: asked again this often, this many times */
const BALANCE_RETRY_MS = 3000
const BALANCE_TRIES = 5

/** The typed amount in whole cents, or why it can't be paid. */
export function parseAmount(text: string): number | string {
  const t = text.trim().replace(/^\$/, '')
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return 'Enter an amount in dollars, like 5 or 12.50.'
  const cents = Math.round(Number(t) * 100)
  if (cents < MIN_USD * 100) return `At least $${MIN_USD.toFixed(2)}.`
  if (cents > MAX_USD * 100) return `At most $${MAX_USD.toLocaleString('en-US')}.`
  return cents
}

/** A top-up refused, in words. */
function explain(err: unknown): string {
  if (err instanceof AccountServiceError) {
    if (err.code === 'topup_below_minimum' || err.code === 'topup_above_maximum') return `0G Pay can’t take that amount (${err.code}).`
    if (err.code === 'pay_conflict') return 'Your account’s payments need a look from 0G first. Send them your account id.'
    if (err.code === 'pay_unavailable') return '0G Pay isn’t answering. Try again in a few minutes.'
    if (err.code === 'account_closing') return 'This account is closing: it can’t take funds.'
    if (err.status === 403) return 'Only the account’s owner can add funds.'
    return `0G’s account service refused (${err.code}).`
  }
  return `Couldn’t reach 0G’s account service: ${(err as Error).message}`
}

type Step = { kind: 'idle' } | { kind: 'opening' } | { kind: 'waiting'; id: string; url: string; since: number } | { kind: 'paid' }

/**
 * The account's funds (D50): its id, to copy and send 0G, and a card
 * top-up. Add funds opens 0G Pay's Stripe checkout in a new tab; this tab
 * reads the top-up until it's paid, then calls onPaid until the account
 * serves again (`funded`). A top-up needs an email sign-in to this account:
 * without one, it asks for one first. Signed in, it shows the account's
 * balance (D53), read again once a top-up is paid.
 */
export function AccountFunds({
  accountId,
  funded,
  signIn,
  onSignedIn,
  onPaid,
  log,
}: {
  accountId: string
  /** the account serves: nothing to wait for */
  funded: boolean
  signIn: StorageSignIn | null
  onSignedIn: (s: StorageSignIn | null) => void
  /** read the account's standing again */
  onPaid: () => void
  log: (msg: string) => void
}) {
  const [amount, setAmount] = useState('5')
  const [step, setStep] = useState<Step>({ kind: 'idle' })
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const onPaidRef = useRef(onPaid)
  onPaidRef.current = onPaid
  const parsed = parseAmount(amount)
  /** the balance in words; null: reading; undefined: not shown (not signed in, or it couldn't be read) */
  const paid = step.kind === 'paid'
  const [balance, setBalance] = useState<{ amount: string; detail: string | null } | null | undefined>(undefined)

  // signed in: the balance, asked again while Pay hasn't been read, and once a top-up is paid
  useEffect(() => {
    if (!signIn) return setBalance(undefined)
    let stop = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async (tries: number) => {
      setBalance((b) => b ?? null)
      try {
        const words = balanceWords(await accountBalance(signIn))
        if (stop) return
        if (words || tries <= 1) return setBalance(words ?? undefined)
        timer = setTimeout(() => void read(tries - 1), BALANCE_RETRY_MS)
      } catch (err) {
        if (stop) return
        if (err instanceof AccountServiceError && err.status === 401) onSignedIn(null)
        setBalance(undefined)
      }
    }
    void read(BALANCE_TRIES)
    return () => {
      stop = true
      clearTimeout(timer)
    }
  }, [signIn, funded, paid, onSignedIn])

  // waiting: read the top-up until paid; paid: read the account until it serves
  useEffect(() => {
    if (step.kind !== 'waiting' && step.kind !== 'paid') return
    if (step.kind === 'paid' && funded) return
    let stop = false
    const timer = setInterval(async () => {
      if (stop || document.visibilityState !== 'visible') return
      if (step.kind === 'paid') return onPaidRef.current()
      if (!signIn) return
      if (Date.now() - step.since > WAIT_MS) {
        setStep({ kind: 'idle' })
        setError('Still not paid. If you did pay, the funds will show here soon; otherwise try again.')
        return
      }
      try {
        if (await topUpPaid(signIn, step.id)) {
          log('Payment received: funds are on their way to your 0G Storage account.')
          setStep({ kind: 'paid' })
          onPaidRef.current()
        }
      } catch (err) {
        if (err instanceof AccountServiceError && err.status === 401) {
          // the sign-in ended: sign in again, then the waiting goes on
          onSignedIn(null)
        }
      }
    }, POLL_MS)
    return () => {
      stop = true
      clearInterval(timer)
    }
  }, [step, funded, signIn, onSignedIn, log])

  // funded once paid: back to the start, for another top-up
  useEffect(() => {
    if (funded && step.kind === 'paid') setStep({ kind: 'idle' })
  }, [funded, step.kind])

  const pay = async () => {
    if (!signIn || typeof parsed !== 'number') return
    setError(null)
    setStep({ kind: 'opening' })
    // the tab first, while the click still counts (a popup blocker lets it through); Stripe's page once known
    const tab = window.open('', '_blank')
    try {
      const { id, url } = await startTopUp(signIn, parsed)
      if (tab) {
        tab.opener = null
        tab.location.href = url
      }
      setStep({ kind: 'waiting', id, url, since: Date.now() })
    } catch (err) {
      tab?.close()
      if (err instanceof AccountServiceError && err.status === 401) onSignedIn(null)
      setError(explain(err))
      setStep({ kind: 'idle' })
    }
  }

  const copyId = () =>
    void navigator.clipboard.writeText(accountId).then(
      () => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      },
      // no clipboard here: show the id to copy by hand
      () => log(`Your 0G Storage account id: ${accountId}`)
    )

  const signInForm = (
    <StorageSignInForm
      submitLabel="Sign in"
      onSignedIn={(s) => {
        if (s.account.id !== accountId) throw new Error('That email’s 0G Storage account isn’t this drive’s. Use the email your drive was set up with.')
        onSignedIn(s)
      }}
    />
  )

  return (
    <div className="account-funds">
      <div className="funds-id">
        <span className="muted">{t("legacy.accountfunds.account_id")}</span>
        <code title={accountId}>{accountId}</code>
        <button className="btn" type="button" onClick={copyId} aria-label={t("legacy.accountfunds.copy_your_0g_storage_account_id")}>
          {copied ? t("common.copied") : t("common.copy")}
        </button>
      </div>
      {balance !== undefined && (
        <div className="funds-balance" role="status">
          <span className="muted">{t("settings.account.balance")}</span>
          {balance ? (
            <span>
              <strong>{balance.amount}</strong>
              {balance.detail && <span className="muted"> · {balance.detail}</span>}
            </span>
          ) : (
            <span className="muted">{t("legacy.accountfunds.reading")}</span>
          )}
        </div>
      )}
      {step.kind === 'waiting' ? (
        <div className="funds-wait" role="status">
          <strong>{t("legacy.accountfunds.waiting_for_your_payment")}</strong>  {t("legacy.accountfunds.pay_on_stripe_s_page_in_the_new_tab_")}
          <div className="banner-actions">
            <a className="btn" href={step.url} target="_blank" rel="noopener noreferrer">
              {t("legacy.accountfunds.open_the_payment_page")}
            </a>
            <button className="btn" type="button" onClick={() => setStep({ kind: 'idle' })}>
              {t("common.cancel")}
            </button>
          </div>
          {!signIn && (
            <>
              <p className="muted">{t("legacy.accountfunds.your_sign_in_ended_sign_in_again_to_")}</p>
              {signInForm}
            </>
          )}
        </div>
      ) : step.kind === 'paid' ? (
        <div className="funds-wait" role="status">
          <strong>{t("legacy.accountfunds.paid")}</strong>  {t("legacy.accountfunds.adding_the_funds_to_your_account")}
        </div>
      ) : !signIn ? (
        <div>
          <p className="muted">{t("legacy.accountfunds.to_see_your_balance_or_add_funds_by_")}</p>
          {signInForm}
        </div>
      ) : (
        <form
          className="banner-actions funds-form"
          onSubmit={(e) => {
            e.preventDefault()
            void pay()
          }}
        >
          <label className="funds-amount">
            <span>$</span>
            <input
              className="key-input"
              inputMode="decimal"
              aria-label={t("funds.amountAria")}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              autoComplete="off"
            />
          </label>
          <button className="btn primary" type="submit" disabled={step.kind === 'opening' || typeof parsed !== 'number'}>
            {step.kind === 'opening' ? t("common.opening") : t("funds.addByCard")}
          </button>
        </form>
      )}
      {typeof parsed === 'string' && step.kind === 'idle' && signIn && amount.trim() !== '' && (
        <p className="error-text"><Icon name="alert" />{parsed}</p>
      )}
      {error && <p className="error-text"><Icon name="alert" />{error}</p>}
      <p className="muted small-print">
        {t("legacy.accountfunds.paid_through_0g_pay_by_stripe_the_fu")}
      </p>
    </div>
  )
}
