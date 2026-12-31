import { useEffect, useSyncExternalStore } from 'react'
import {
  lastUsedWallet,
  pickerOpen,
  resolvePicker,
  subscribePicker,
  subscribeWallets,
  walletSnapshot,
} from './wallet'
import { closeOnBackdrop } from './backdrop'

import { t } from './i18n'
/** The "choose a wallet" dialog chooseWallet() opens when several are installed. */
export function WalletPicker() {
  const open = useSyncExternalStore(subscribePicker, pickerOpen)
  const wallets = useSyncExternalStore(subscribeWallets, walletSnapshot)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') resolvePicker(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  if (!open) return null
  const last = lastUsedWallet()
  return (
    <div className="modal-backdrop" {...closeOnBackdrop(() => resolvePicker(null))}>
      <div className="modal wallet-picker" role="dialog" aria-label={t("wallet.picker.title")} onClick={(e) => e.stopPropagation()}>
        <h2>{t("wallet.picker.title")}</h2>
        <ul className="wallet-list">
          {wallets.map((w) => (
            <li key={w.id}>
              <button className="wallet-option" onClick={() => resolvePicker(w)} autoFocus={w === wallets[0]}>
                {w.icon ? <img src={w.icon} alt="" /> : <span className="wallet-icon-blank" aria-hidden="true" />}
                <span className="wallet-name">
                  {w.name}
                  {w.hint && <span className="wallet-hint">{w.hint}</span>}
                </span>
                {w.id === last && <span className="wallet-last">{t("wallet.picker.lastUsed")}</span>}
              </button>
            </li>
          ))}
        </ul>
        <p className="muted small-print">
          {t("legacy.walletpicker.your_drive_belongs_to_your_account_n")}
        </p>
        <div className="modal-actions">
          <button className="btn" onClick={() => resolvePicker(null)}>
            {t("common.cancel")}
          </button>
        </div>
      </div>
    </div>
  )
}
