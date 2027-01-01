import { useState } from 'react'
import { AccountServiceError } from '@0gdrive/core'
import { Icon } from './icons'
import { sendCode, signIn, type StorageSignIn } from './v2drive'

import { t } from './i18n'
/** The account service's refusals, in words. */
function explain(err: unknown): string {
  if (err instanceof AccountServiceError) {
    if (err.code === 'bad_code') return 'That code is wrong or has expired. Check it, or send a new one.'
    if (err.code === 'rate_limited' || err.code === 'locked_out') return 'Too many tries. Wait a few minutes, then try again.'
    if (err.status === 400) return 'Check the email address.'
    return `0G’s account service refused (${err.code}).`
  }
  return `Couldn’t reach 0G’s account service: ${(err as Error).message}`
}

/**
 * Sign in to 0G Storage with an emailed code (D48): the account there owns
 * the drive's files and pays for them. Two steps in one form: the address,
 * then the code.
 */
export function StorageSignInForm({ onSignedIn, submitLabel = 'Continue' }: { onSignedIn: (s: StorageSignIn) => void | Promise<void>; submitLabel?: string }) {
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [sentTo, setSentTo] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const send = async () => {
    setBusy('Sending…')
    setError(null)
    try {
      await sendCode(email)
      setSentTo(email.trim())
      setCode('')
    } catch (err) {
      setError(explain(err))
    } finally {
      setBusy(null)
    }
  }

  const verify = async () => {
    if (!sentTo) return
    setBusy('Signing in…')
    setError(null)
    try {
      const s = await signIn(sentTo, code)
      setBusy('Looking for your drive…')
      await onSignedIn(s)
    } catch (err) {
      setError(err instanceof AccountServiceError ? explain(err) : (err as Error).message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="storage-signin">
      {!sentTo ? (
        <form
          className="banner-actions"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          <input
            className="key-input"
            type="email"
            inputMode="email"
            autoComplete="email"
            placeholder={t("auth.emailPlaceholder")}
            aria-label={t("auth.emailLabel")}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <button className="btn primary" type="submit" disabled={busy !== null || !/^\S+@\S+\.\S+$/.test(email.trim())}>
            {busy ?? t("auth.emailCode")}
          </button>
        </form>
      ) : (
        <form
          className="banner-actions"
          onSubmit={(e) => {
            e.preventDefault()
            void verify()
          }}
        >
          <input
            className="key-input"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder={t("legacy.storagesignin.code_from_the_email")}
            aria-label={t("legacy.storagesignin.code_from_the_email_2")}
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          <button className="btn primary" type="submit" disabled={busy !== null || !code.trim()}>
            {busy ?? submitLabel}
          </button>
          <button className="btn" type="button" disabled={busy !== null} onClick={() => setSentTo(null)}>
            {t("legacy.storagesignin.use_another_email")}
          </button>
        </form>
      )}
      {sentTo && !error && <p className="muted">{t("legacy.storagesignin.we_sent_a_code_to")} {sentTo}.</p>}
      {error && (
        <p className="error-text">
          <Icon name="alert" />
          {error}
        </p>
      )}
    </div>
  )
}
