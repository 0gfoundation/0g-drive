// On a phone with no wallet in the browser, a way in: open this page in a
// wallet app's own browser, which has the wallet built in (our wallet code
// works there unchanged). Links are the wallets' documented ones:
//   MetaMask  https://link.metamask.io/dapp/{site without https://}
//             (docs.metamask.io → MetaMask Connect → Use deeplinks)
//   Trust     https://link.trustwallet.com/open_url?coin_id=60&url={url}
//             (developer.trustwallet.com → Deep linking)
//   OKX       https://web3.okx.com/download?deeplink={okx://wallet/dapp/url?dappUrl={url}}
//             (web3.okx.com → App universal link)
//   Coinbase  https://go.cb-w.com/dapp?cb_url={url}
//             (docs.cdp.coinbase.com → Wallet SDK → Deep link)
// Plain <a> links: universal links open the app only from a real tap.

import { useState } from 'react'
import { useI18n } from './i18n'

export interface WalletAppLink {
  name: string
  href: string
}

export function walletAppLinks(pageUrl: string): WalletAppLink[] {
  const enc = encodeURIComponent(pageUrl)
  return [
    { name: 'MetaMask', href: `https://link.metamask.io/dapp/${pageUrl.replace(/^https?:\/\//, '')}` },
    { name: 'Trust Wallet', href: `https://link.trustwallet.com/open_url?coin_id=60&url=${enc}` },
    {
      name: 'OKX Wallet',
      href: `https://web3.okx.com/download?deeplink=${encodeURIComponent(`okx://wallet/dapp/url?dappUrl=${enc}`)}`,
    },
    { name: 'Coinbase Wallet', href: `https://go.cb-w.com/dapp?cb_url=${enc}` },
  ]
}

/** A touch device (phone or tablet): no wallet extensions there. */
export function isTouchDevice(): boolean {
  try {
    return window.matchMedia('(pointer: coarse)').matches
  } catch {
    return false
  }
}

/** `alternative`: shown under WalletConnect's "Connect your wallet app", as the other way in. */
export function OpenInWallet({ alternative = false }: { alternative?: boolean }) {
  const { t, renderWithSlots } = useI18n()
  const [copied, setCopied] = useState(false)
  const url = window.location.href
  return (
    <div className="open-in-wallet">
      <p className="hero-hint">{alternative ? t('openInWallet.altHint') : t('openInWallet.mainHint')}</p>
      <div className="wallet-apps">
        {walletAppLinks(url).map((w) => (
          <a key={w.name} className="btn wallet-app" href={w.href} rel="noopener">
            {w.name}
          </a>
        ))}
      </div>
      <p className="muted small-print">
        {renderWithSlots('openInWallet.otherFoot', {
          action: (
            <button
              className="link"
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(url).then(() => setCopied(true), () => undefined)
              }}
            >
              {copied ? t('share.linkCopied') : t('openInWallet.copyLink')}
            </button>
          ),
        })}
      </p>
    </div>
  )
}
