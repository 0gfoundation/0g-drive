import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import qrcode from 'qrcode-generator'
import {
  WALLET_APPS,
  cancelWalletConnect,
  connectLink,
  connectingVia,
  subscribeWc,
  walletAppLink,
  wcDebugEnabled,
  wcDebugLog,
  wcState,
} from './walletConnect'
import { isTouchDevice } from './OpenInWallet'
import { closeOnBackdrop } from './backdrop'

import { t } from './i18n'
/** The pairing link as a QR code (SVG path, dark modules on white). */
function QrCode({ text }: { text: string }) {
  const { size, path } = useMemo(() => {
    const qr = qrcode(0, 'M')
    qr.addData(text)
    qr.make()
    const n = qr.getModuleCount()
    let d = ''
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) d += `M${x} ${y}h1v1h-1z`
    return { size: n, path: d }
  }, [text])
  // a 4-module quiet zone, as scanners expect
  return (
    <svg className="wc-qr" viewBox={`-4 -4 ${size + 8} ${size + 8}`} role="img" aria-label={t("wc.qrAria")} shapeRendering="crispEdges">
      <rect x="-4" y="-4" width={size + 8} height={size + 8} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  )
}

/**
 * WalletConnect, in the page: the QR code (laptop) or wallet-app links
 * (phone) while pairing, and a "approve in your wallet" bar while a request
 * waits in a wallet that isn't in this browser.
 */
export function WalletConnectDialog() {
  const s = useSyncExternalStore(subscribeWc, wcState)
  const [copied, setCopied] = useState(false)
  const [showQr, setShowQr] = useState(false)
  const touch = isTouchDevice()

  useEffect(() => {
    if (!s.uri) {
      setCopied(false)
      setShowQr(false)
      return
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancelWalletConnect()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [s.uri])

  if (s.uri) {
    const copy = () => void navigator.clipboard?.writeText(s.uri!).then(() => setCopied(true), () => undefined)
    return (
      <div className="modal-backdrop" {...closeOnBackdrop(cancelWalletConnect)}>
        <div className="modal wc-dialog" role="dialog" aria-label={t("wc.dialogAria")} onClick={(e) => e.stopPropagation()}>
          {touch ? (
            <>
              <h2>{t("wc.connectAppTitle")}</h2>
              {s.waitingFor ? (
                <p className="wc-waiting">
                  {t("legacy.walletconnectdialog.approve_the_connection_in")} {s.waitingFor}{t("legacy.walletconnectdialog.then_come_back_to_this_page")}
                </p>
              ) : (
                <p className="muted">{t("legacy.walletconnectdialog.pick_the_wallet_app_on_this_phone_it")}</p>
              )}
              <div className="wallet-apps">
                {WALLET_APPS.map((app) => (
                  <a key={app.id} className="btn wallet-app" href={connectLink(app, s.uri!)} rel="noopener" onClick={() => connectingVia(app)}>
                    {app.name}
                  </a>
                ))}
              </div>
              <p className="muted small-print">
                {t("legacy.walletconnectdialog.another_wallet")}{' '}
                <button className="link" type="button" onClick={copy}>
                  {copied ? t("share.linkCopied") : t("wc.copyConnectionLink")}
                </button>{' '}
                {t("legacy.walletconnectdialog.and_paste_it_in_its_walletconnect_sc")}{' '}
                <button className="link" type="button" onClick={() => setShowQr((v) => !v)}>
                  {showQr ? t("wc.hideQr") : t("wc.showQr")}
                </button>{' '}
                {t("legacy.walletconnectdialog.to_scan_from_another_device")}
              </p>
              {showQr && <QrCode text={s.uri} />}
            </>
          ) : (
            <>
              <h2>{t("legacy.walletconnectdialog.scan_with_your_phone_s_wallet")}</h2>
              <QrCode text={s.uri} />
              <p className="muted">
                {t("legacy.walletconnectdialog.open_your_wallet_app_metamask_trust_")}
              </p>
              <p className="muted small-print">
                {t("legacy.walletconnectdialog.a_desktop_wallet")}{' '}
                <button className="link" type="button" onClick={copy}>
                  {copied ? t("share.linkCopied") : t("wc.copyConnectionLink")}
                </button>{' '}
                {t("legacy.walletconnectdialog.and_paste_it_there")}
              </p>
            </>
          )}
          <div className="modal-actions">
            <button className="btn" onClick={cancelWalletConnect}>
              {t("common.cancel")}
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (s.pending > 0) {
    const link = touch ? walletAppLink() : null
    const who = s.peer ?? 'your wallet'
    return (
      <div className="wc-approve" role="status">
        <span>{touch ? t("legacy.walletconnectdialog.approve_in_p0_then_come_back_here", { p0: who }) : t("legacy.walletconnectdialog.approve_on_your_phone_in_p0", { p0: who })}</span>
        {link && (
          <a className="btn primary" href={link} rel="noopener">
            {t("legacy.walletconnectdialog.open")} {who}
          </a>
        )}
      </div>
    )
  }
  return null
}

/** With ?debug=wc: WalletConnect's log on the page, for a phone without a console. */
export function WalletConnectDebug() {
  const [, setTick] = useState(0)
  const [copied, setCopied] = useState(false)
  useEffect(() => subscribeWc(() => setTick((t) => t + 1)), [])
  if (!wcDebugEnabled()) return null
  const lines = wcDebugLog()
  const copy = () => {
    void navigator.clipboard?.writeText(lines.join('\n')).then(() => setCopied(true))
  }
  return (
    <section className="wc-debug" aria-label={t("wc.debugTitle")}>
      <div className="wc-debug-head">
        <strong>{t("wc.debugTitle")}</strong>
        <button className="btn small" onClick={copy}>
          {copied ? t("common.copied") : t("common.copy")}
        </button>
      </div>
      <pre>{lines.slice(-80).join('\n') || t("wc.debugEmpty")}</pre>
    </section>
  )
}
