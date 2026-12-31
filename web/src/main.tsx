import React from 'react'
import ReactDOM from 'react-dom/client'
import { setNodeRelay } from '@0gdrive/core'
import App from './App'
import { ErrorBoundary } from './ErrorBoundary'
import { WalletPicker } from './WalletPicker'
import { AskDialog } from './AskDialog'
import { WalletConnectDebug, WalletConnectDialog } from './WalletConnectDialog'
// Bundled variable fonts (no font request leaves the site): the wght axis only
import '@fontsource-variable/albert-sans/wght.css'
import '@fontsource-variable/inter/wght.css'
import './tokens.css'
import './style.css'

// Storage nodes speak plain HTTP, which an https page may not call: route
// them through this site's relay (api/node.ts). VITE_NODE_RELAY=1 uses the
// relay in local dev too.
if (location.protocol === 'https:' || import.meta.env.VITE_NODE_RELAY) setNodeRelay(`${location.origin}/_node/`)

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
      <WalletPicker />
      <AskDialog />
      <WalletConnectDialog />
      <WalletConnectDebug />
    </ErrorBoundary>
  </React.StrictMode>
)
