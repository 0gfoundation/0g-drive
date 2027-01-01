import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import {
  bytesToHex,
  createMasterKey,
  decryptDownloaded,
  generateFileKey,
  getMasterKeyHex,
  getNetworkConfig,
  hexToBytes,
  importMasterKey,
  unwrapFileKey,
  unwrapFileKeyWithPrivateKey,
  wrapFileKey,
  buildShareLink,
  parseShareLink,
  unlockShareKey,
  DriveStore,
  TRASH_PATH,
  TRASH_DAYS,
  fileNameProblem,
  timed,
  uniqueName,
  folderNameProblem,
  emptyCategories,
  type AccountCard,
  type Standing,
  type DriveCategories,
  type V2Backend,
  type DriveState,
  type FileMeta,
  type DownloadOpts,
  type SharePayload,
  type EncryptedSharePayload,
} from '@0gdrive/core'
import {
  activeProvider,
  chooseWallet,
  clearStoredDriveSecrets,
  connectWallet,
  disconnectWallet,
  hasExtension,
  hasWallet,
  lastUsedWallet,
  onAccountsChanged,
  onChainChanged,
  reconnectWallet,
  selectWallet,
  switchWallet,
  type WalletState,
} from './wallet'
import { WALLETCONNECT_ID, resetWalletConnect } from './walletConnect'
import { Logo } from './Logo'
import { keepConnectionsWarm, preconnect } from './keepWarm'
import {
  V2_RECORD_NETWORK,
  accountStanding,
  backendFor,
  balanceByKey,
  driveAccountFiles,
  emptyDriveAccount,
  emptySignedInAccount,
  balanceWords,
  isUnregistered,
  keyMatches,
  lookupDriveByKey,
  lookupDriveInAccountOf,
  lookupDriveIn,
  readShared,
  shareGrant,
  SHARE_DAYS,
  registerDriveKey,
  registerReadKey,
  restoreByPassword as unlockByPassword,
  restoreBySignature as unlockBySignature,
  setupDrive,
  setupDriveWithPassword,
  signedInAccountFiles,
  standingOf,
  stoppedWords,
  storageRefusal,
  withPassword,
  UnstableSignatureError,
  type StorageSignIn,
} from './v2drive'
import { StorageSignInForm } from './StorageSignIn'
import { AccountFunds } from './AccountFunds'
import { closeOnBackdrop } from './backdrop'
import { saveBytes, saveFile, fileOf, type Saved } from './saveFile'
import { askConfirm, askText } from './AskDialog'
import { Icon, type IconName } from './icons'
import { useTheme } from './theme'
import { showDeleted, showMoved, showRenamed, showRestored, showTrashed, useChanges } from './changes'
import { Toast, useToast } from './Toast'
import { OpenInWallet, isTouchDevice } from './OpenInWallet'
import { FileIcon } from './fileIcons'
import { FILE_CACHE_MAX_BYTES, cachedOrDownload, fileCacheKey } from './fileCache'
import { FileThumb, PreviewModal, canPreview, makeThumbnail } from './Preview'
import { setThumbSaving } from './thumbStore'
import { AssistantPanel, highlight, isNarrow, type DriveStatus } from './Assistant'
import { SearchBox, SearchResults, SuggestionsPanel, useSmartDrive } from './SmartSearch'
import { CategoriesView, CategorizeDialog, useCategories, useSuggestions } from './Categories'
import { addOwn, pin, removeOwn, renameOwn, sectionsOf, TOPICS, type Category } from './ai/categories'
import { openPendingSearch, pendingSearch } from './searchPending'
import { describeModelStatus, entryForRename, getModelStatus, modelErrorReason, indexFile, isPhone, isPhoto, modelEta, modelsLoading, smartSearchEnabled, subscribeModelStatus } from './ai/client'

const NETWORK = getNetworkConfig('testnet', 'turbo')
preconnect(NETWORK)

interface Activity {
  id: number
  ts: number
  msg: string
  percent?: number
}

/** What to do with uploads whose names are taken (see uploadFiles). */
type DupChoice = { kind: 'replace' | 'keep'; names: string[] } | { kind: 'skip' | 'cancel' }

/** A dropped file whose name is taken, as the dialog shows it. */
interface DupItem {
  name: string
  /** "name (1).ext": the name field starts with it */
  suggestion: string
  /** a file of that name is in the folder (not just queued, or repeated in the drop) */
  replaceable: boolean
}

interface QueueItem {
  id: string
  name: string
  /** the folder it goes to */
  path?: string
  size: number
  state: 'queued' | 'uploading' | 'sealing' | 'registering' | 'done' | 'error'
  message?: string
  percent?: number
}

interface FileSystemWritableLike {
  write(data: Uint8Array): Promise<void>
  close(): Promise<void>
}

declare global {
  interface Window {
    showSaveFilePicker?: (opts?: {
      suggestedName?: string
      types?: Array<{ description: string; accept: Record<string, string[]> }>
    }) => Promise<{ createWritable: () => Promise<FileSystemWritableLike> }>
  }
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function fmtDate(ts: number): string {
  return new Date(ts).toLocaleString()
}

/** How long a transaction may take to show in the wallet's balance before we stop reading it. */
const TX_SHOW_MS = 60_000
const DAY_MS = 24 * 60 * 60 * 1000

/** A trashed file's line: where it came from, and when it goes. */
function trashNote(f: FileMeta): string {
  const left = trashDaysLeft(f)
  const from = f.originalPath ? `from ${f.originalPath}` : ''
  const goes = left === null ? '' : left <= 1 ? 'deleted within a day' : `${left} days left`
  return [from, goes].filter(Boolean).join(' · ')
}
/** Housekeeping (expired trash, leftover files) waits this long after the drive opens. */
const HOUSEKEEPING_AFTER_MS = 20_000
/** how often an open drive checks for changes made on another device */
const BG_SYNC_MS = 30_000

/** The open folder after a change from elsewhere: followed if renamed or moved, else its nearest folder still there. */
function followFolder(path: string, before: DriveState | null, next: DriveState): string {
  if (path === '' || next.paths.includes(path)) return path
  const id = before?.tree.idOf(path)
  const moved = id ? next.tree.pathOf(id) : null
  if (moved !== null) return moved
  let up = path
  while (up.includes('/')) {
    up = up.slice(0, up.lastIndexOf('/'))
    if (next.paths.includes(up)) return up
  }
  return ''
}

/** Whole days until a trashed file is deleted forever (null: not dated yet). */
function trashDaysLeft(f: FileMeta): number | null {
  return typeof f.trashedAt === 'number' ? Math.max(0, Math.ceil((f.trashedAt + TRASH_DAYS * DAY_MS - Date.now()) / DAY_MS)) : null
}

/** where what emptying the account did waits for the start screen, over the reload that closes the drive (D55) */
const EMPTIED_KEY = '0gdrive:emptied'

/** How often the wallet's balance and the storage account's standing are read again while the tab is shown. */
const BALANCE_POLL_MS = 30_000
/** How often the account's balance is read by the drive's read-only key while the tab is shown (0G reads it from Pay every minute). */
const ACCOUNT_BALANCE_POLL_MS = 60_000

function shortHash(hash: string): string {
  return hash.length > 14 ? `${hash.slice(0, 8)}…${hash.slice(-6)}` : hash
}

/** What the rename dialog is renaming. */
type RenameTarget = { kind: 'file'; meta: FileMeta } | { kind: 'folder'; path: string }

/** The last segment of a folder path. */
function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** The folder a path sits in ('' = My drive). */
function parentOf(path: string): string {
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
}

/** What the move picker is moving: a folder, or files from one folder. */
type MoveTarget = { kind: 'folder'; path: string } | { kind: 'files'; ids: string[]; from: string; label: string }

/** Folder paths in tree order (each folder followed by its subfolders). */
function treeOrder(paths: string[]): string[] {
  const out: string[] = []
  const walk = (nodes: TreeNode[]) => nodes.forEach((n) => { out.push(n.path); walk(n.children) })
  walk(buildTree(paths))
  return out
}

/** Immediate subfolders of `path` according to the drive index. */
function subFolders(drive: DriveState, path: string): string[] {
  const prefix = path === '' ? '' : path + '/'
  return drive.paths
    .filter((f) => f.startsWith(prefix) && f.slice(prefix.length).indexOf('/') === -1)
    .sort()
}

/**
 * One line of the sidebar's Security list. The rows share one grid, so
 * labels, statuses and actions each line up in their own column.
 */
function SecRow({
  id,
  label,
  hint,
  status,
  action,
}: {
  id: string
  /** none: the section's heading names the row (its cells then span two columns) */
  label?: string
  hint: string
  status?: React.ReactNode
  /** none: the status takes the action's column too (the sidebar is narrow) */
  action?: React.ReactNode
}) {
  const cls = ['sec-status', !label && 'sec-wide', !action && 'sec-span'].filter(Boolean).join(' ')
  return (
    <div className="sec-row" data-row={id}>
      {label && <span className="sec-label" title={hint}>{label}</span>}
      <span className={cls} title={label ? undefined : hint}>
        {status}
      </span>
      {action ? <span className="sec-act">{action}</span> : null}
    </div>
  )
}

const FOLDED_KEY = '0gdrive:folded-sections'

/** The sidebar sections folded on this device (all open at first). */
function loadFolded(): Set<string> {
  try {
    const v = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? '[]')
    return new Set(Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

/**
 * A sidebar section whose heading folds it. Folded, the heading carries a
 * one-line summary (the balance, what's missing), so nothing that needs
 * attention is hidden; the body stays in the page, hidden.
 */
function SideSection({
  id,
  title,
  summary,
  folded,
  onToggle,
  children,
}: {
  id: string
  title: string
  summary?: React.ReactNode
  folded: boolean
  onToggle: (id: string) => void
  children: React.ReactNode
}) {
  return (
    <div className={`sidebar-sec${folded ? ' folded' : ''}`} data-guide={id}>
      <button className="sec-heading sec-fold" aria-expanded={!folded} aria-controls={`sec-body-${id}`} onClick={() => onToggle(id)}>
        <svg className="sec-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
        <span className="sec-title">{title}</span>
        {folded && summary ? <span className="sec-summary">{summary}</span> : null}
      </button>
      <div className="sec-body" id={`sec-body-${id}`} hidden={folded}>
        {children}
      </div>
    </div>
  )
}

const SecOff = ({ children }: { children: React.ReactNode }) => <span className="sec-off">{children}</span>

function SecOk({ children }: { children: React.ReactNode }) {
  return (
    <span className="sec-ok">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
      {children}
    </span>
  )
}

// ─── Folder tree helpers ──────────────────────────────────────────────

interface TreeNode {
  name: string
  path: string
  children: TreeNode[]
}

function buildTree(folders: string[]): TreeNode[] {
  const root: TreeNode[] = []
  for (const f of [...folders].sort()) {
    const parts = f.split('/')
    let level = root
    let path = ''
    for (const p of parts) {
      path = path ? path + '/' + p : p
      let node = level.find((n) => n.name === p)
      if (!node) {
        node = { name: p, path, children: [] }
        level.push(node)
      }
      level = node.children
    }
  }
  return root
}

// ─── Hero art and the welcome panel ─────────────────────────────────

function HeroIcon() {
  return (
    <svg className="hero-icon" viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="og-grad" x1="0" y1="0" x2="48" y2="48">
          <stop offset="0" stopColor="#b75fff" />
          <stop offset="1" stopColor="#4932c4" />
        </linearGradient>
      </defs>
      <path d="M14 16a9 9 0 0 1 17.6-2.6A7.5 7.5 0 0 1 38 20.5c0 4.1-3.4 7.5-7.5 7.5H16a6.5 6.5 0 0 1-2-12.7z"
        fill="url(#og-grad)" opacity="0.16" />
      <path d="M14 16a9 9 0 0 1 17.6-2.6A7.5 7.5 0 0 1 38 20.5c0 4.1-3.4 7.5-7.5 7.5H16a6.5 6.5 0 0 1-2-12.7z"
        stroke="url(#og-grad)" strokeWidth="1.8" />
      <path d="M18 24h12v9a3 3 0 0 1-3 3h-6a3 3 0 0 1-3-3z" fill="url(#og-grad)" opacity="0.9" />
      <path d="M21 28h6M21 31h6" stroke="#0a0a0c" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

/** First screen before a wallet is connected: what 0GDrive is for, and the way in. */
function Welcome({ onConnect, busy, error }: { onConnect: () => void; busy: 'reconnecting' | 'connecting' | null; error: string | null }) {
  // WalletConnect's saved data can get stuck (a private tab worked where the
  // normal one hung): after an error, or a wait this long, offer to start over
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    setSlow(false)
    if (!busy) return
    const t = setTimeout(() => setSlow(true), 8000)
    return () => clearTimeout(t)
  }, [busy])
  const [resetting, setResetting] = useState(false)
  const startOver = async () => {
    setResetting(true)
    await resetWalletConnect()
    location.reload()
  }
  const offerStartOver = lastUsedWallet() === WALLETCONNECT_ID && (!!error || slow)
  return (
    <section className="hero welcome" aria-labelledby="welcome-title">
      <HeroIcon />
      <h1 id="welcome-title">Your files, for your eyes only.</h1>
      <p className="welcome-sub">
        Encrypted on your device before upload. Only you, and the people you share with, can open
        them. Not 0G, not the storage nodes.
      </p>
      {hasWallet() ? (
        <button className="btn primary welcome-cta" onClick={onConnect} disabled={busy !== null}>
          {busy === 'reconnecting'
            ? 'Reconnecting…'
            : busy === 'connecting'
              ? 'Connecting…'
              : hasExtension() ? 'Get started' : isTouchDevice() ? 'Connect your wallet app' : 'Get started with a phone wallet'}
        </button>
      ) : (
        !isTouchDevice() && <p className="hero-hint">Install a wallet extension such as MetaMask or Rabby to start.</p>
      )}
      {error && <p className="error-text welcome-error" role="alert"><Icon name="alert" />{error}</p>}
      {offerStartOver && (
        <p className="welcome-start-over">
          {slow && !error ? 'Taking too long? ' : ''}
          <button className="btn small" onClick={startOver} disabled={resetting}>
            {resetting ? 'Starting over…' : 'Start a new connection'}
          </button>
        </p>
      )}
      {/* a phone browser: WalletConnect (above) or the wallet app's own browser */}
      {!hasExtension() && isTouchDevice() && <OpenInWallet alternative={hasWallet()} />}
      <p className="hero-hint">Connect to open your drive, or create one in a click.</p>
    </section>
  )
}

// ─── Action icons (inline SVG, no deps; file-type icons: fileIcons.tsx) ──


/** Button content: icon always, label hidden on narrow screens. */
/** Select-all checkbox: checked when every file is selected, a dash when
 *  only some are; a click selects all, or clears when all are selected. */
function SelectAllBox({ total, selected, onChange }: { total: number; selected: number; onChange: () => void }) {
  return (
    <input
      type="checkbox"
      ref={(el) => {
        if (el) el.indeterminate = selected > 0 && selected < total
      }}
      checked={total > 0 && selected === total}
      onChange={onChange}
      aria-label="select all"
    />
  )
}

function ActionLabel({ icon }: { icon: IconName }) {
  return <Icon name={icon} className="btn-ico" />
}

function FolderGlyph({ open }: { open?: boolean }) {
  return (
    <svg className="tree-folder-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={open ? 'M3 7V5h6l2 2h10v3' : 'M3 7V5h6l2 2h9a1 1 0 011 1v1'} />
      <path d={open ? 'M3 10h18l-2 10H5z' : 'M3 7l2 12h14l2-10H3z'} />
    </svg>
  )
}

/** Rows past this depth keep its indent; thin guide bars show how much deeper they are. */
const TREE_INDENT_LEVELS = 4

/** The breadcrumb shows this many of a deep path's last folders, the rest behind "…". */
const CRUMBS_SHOWN = 2

/**
 * A folder and the folders it leads straight into: while a folder holds one
 * subfolder and no files, the two share a row ("a / b / c").
 */
function treeChain(node: TreeNode, hasFiles: (p: string) => boolean, unfolded: string[]): TreeNode[] {
  const chain = [node]
  let last = node
  while (last.children.length === 1 && !hasFiles(last.path) && !unfolded.includes(last.path)) {
    last = last.children[0]
    chain.push(last)
  }
  return chain
}

function TreeRow({
  node, depth, currentPath, expanded, unfolded, hasFiles, onToggle, onUnfold, onSelect, onRename, onMove, onRemove, disabled,
}: {
  node: TreeNode
  depth: number
  currentPath: string
  expanded: string[]
  /** folders whose shared row was unfolded into a row each */
  unfolded: string[]
  hasFiles(p: string): boolean
  onToggle(p: string): void
  onUnfold(paths: string[]): void
  onSelect(p: string): void
  onRename(p: string): void
  onMove(p: string): void
  onRemove(p: string): void
  disabled: boolean
}) {
  const chain = treeChain(node, hasFiles, unfolded)
  const last = chain[chain.length - 1]
  const isOpen = expanded.includes(last.path)
  const here = chain.find((n) => n.path === currentPath)
  // the actions work on the folder you're in when it's part of the row, else the deepest one
  const target = here ?? last
  // a long shared row shows two names (the open one, if it's in the row, and the last); "…" holds the rest
  const hereAt = here ? chain.indexOf(here) : -1
  const shown = new Set(hereAt >= 0 && hereAt < chain.length - 2 ? [hereAt, chain.length - 1] : [chain.length - 2, chain.length - 1])
  const extra = Math.min(depth - TREE_INDENT_LEVELS, 3)
  return (
    <div>
      <div className={`tree-row${here ? ' selected' : ''}`} style={{ paddingLeft: 4 + Math.min(depth, TREE_INDENT_LEVELS) * 16 }}>
        {extra > 0 && (
          <span className="tree-deep" aria-hidden="true">
            {Array.from({ length: extra }, (_, i) => <i key={i} />)}
          </span>
        )}
        <button
          className={`tree-caret${last.children.length === 0 ? ' spacer' : ''}`}
          onClick={() => last.children.length > 0 && onToggle(last.path)}
          aria-label={isOpen ? 'collapse' : 'expand'}
        >
          {last.children.length > 0 && <Icon name="chevron" className={`ico tree-chevron${isOpen ? ' open' : ''}`} />}
        </button>
        {chain.length === 1 ? (
          <button className="tree-label" onClick={() => onSelect(node.path)} title={node.path}>
            <FolderGlyph open={isOpen} />
            <span className="tree-name">{node.name}</span>
          </button>
        ) : (
          <div className="tree-chain" title={last.path}>
            <FolderGlyph open={isOpen} />
            {chain.map((n, i) => {
              if (!shown.has(i)) {
                // one "…" for each run of folded names; it unfolds the row
                if (shown.has(i - 1) || i === 0) {
                  return (
                    <Fragment key={n.path}>
                      {i > 0 && <span className="tree-sep" aria-hidden="true">/</span>}
                      <button className="tree-more" onClick={() => onUnfold(chain.slice(0, -1).map((c) => c.path))}
                        title={chain.filter((_, j) => !shown.has(j)).map((c) => c.name).join(' / ')}
                        aria-label={`Show all ${chain.length} folders`}>
                        …
                      </button>
                    </Fragment>
                  )
                }
                return null
              }
              return (
                <Fragment key={n.path}>
                  {i > 0 && <span className="tree-sep" aria-hidden="true">/</span>}
                  <button className={`tree-label tree-seg${n === here ? ' here' : ''}`} onClick={() => onSelect(n.path)} title={n.path}>
                    <span className="tree-name">{n.name}</span>
                  </button>
                </Fragment>
              )
            })}
          </div>
        )}
        <span className="tree-acts">
          <button className="tree-act tree-rename" disabled={disabled} onClick={() => onRename(target.path)}
            title={`Rename ${target.name}`} aria-label="Rename folder">
            <Icon name="rename" />
          </button>
          <button className="tree-act tree-move" disabled={disabled} onClick={() => onMove(target.path)}
            title={`Move ${target.name}`} aria-label="Move folder">
            <Icon name="move" />
          </button>
          <button className="tree-act tree-remove" disabled={disabled} onClick={() => onRemove(target.path)}
            title={`Move ${target.name} (and contents) to trash`} aria-label="Trash folder">
            <Icon name="trash" />
          </button>
        </span>
      </div>
      {isOpen &&
        last.children.map((ch) => (
          <TreeRow key={ch.path} node={ch} depth={depth + 1} currentPath={currentPath}
            expanded={expanded} unfolded={unfolded} hasFiles={hasFiles} onToggle={onToggle} onUnfold={onUnfold} onSelect={onSelect} onRename={onRename} onMove={onMove} onRemove={onRemove}
            disabled={disabled} />
        ))}
    </div>
  )
}

// ─── Recipient view (opened via a share link; no wallet needed) ───────

const ROOT_HASH_RE = /^0x[0-9a-fA-F]{64}$/

export function hasValidShareRootHashes(roots: unknown): roots is string[] {
  return Array.isArray(roots) && roots.length > 0 && roots.every((h) => typeof h === 'string' && ROOT_HASH_RE.test(h))
}

function ShareView({
  mode,
  payload,
  onExit,
  log,
}: {
  mode: 'link' | 'encrypted'
  payload: SharePayload | EncryptedSharePayload
  onExit: () => void
  log: (msg: string) => void
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [keyInput, setKeyInput] = useState('')
  const [error, setError] = useState<string | null>(null)
  /** downloaded, waiting for a tap to save (Chrome on iPhone's share sheet) */
  const [ready, setReady] = useState<File | null>(null)
  const p = payload as SharePayload & EncryptedSharePayload
  /** opened with a wallet signature (derived sharing key) vs. a pasted raw key (legacy links) */
  const viaWallet = mode === 'encrypted' && p.d === 1

  /** The recipient's sharing private key, from this device or a wallet signature. */
  const walletShareKey = async (): Promise<Uint8Array | null> => {
    if (!hasWallet()) {
      throw new Error('No Ethereum wallet detected. Open this link in a browser with the recipient’s wallet.')
    }
    const option = await chooseWallet()
    if (!option) return null
    setBusy('Connecting wallet…')
    const { BrowserProvider } = await import('ethers')
    const provider = new BrowserProvider(selectWallet(option))
    await provider.send('eth_requestAccounts', [])
    const signer = await provider.getSigner()
    const address = await signer.getAddress()
    if (address.toLowerCase() !== p.to.toLowerCase()) {
      throw new Error(`This file was shared with ${shortHash(p.to)}, but your wallet is on ${shortHash(address)}. Switch accounts and try again.`)
    }
    setBusy('Waiting for signature…')
    const key = await unlockShareKey(signer, address)
    if (p.p && key.pubKey.toLowerCase() !== p.p.toLowerCase()) {
      throw new Error(
        'Your wallet produced a different sharing key than this link was made for. ' +
        'Ask the sender for a new link; if it happens again, your wallet may not sign deterministically.'
      )
    }
    return key.privateKey
  }

  const save = async () => {
    setError(null)
    try {
      const privateKey = viaWallet ? await walletShareKey() : keyInput.trim()
      if (privateKey === null) return // wallet picker dismissed
      // links made before the drive moved to V2 name V1 files (with their txSeqs), which are gone
      if (p.q?.length) throw new Error('This link is from 0GDrive’s previous storage network, which is no longer used. Ask the sender for a new link.')
      // since 0G Storage v0.4.0 a file opens only with a grant in its link (D56)
      if (!p.g) throw new Error('This link was made before 0G Storage made files private (December 2026), so it no longer opens the file. Ask the sender for a new link.')
      if (p.x && p.x < Date.now()) throw new Error(`This link ended on ${new Date(p.x).toLocaleString()}. Ask the sender for a new link.`)
      if (!hasValidShareRootHashes(p.r)) throw new Error('This share link is malformed. Ask the sender for a new link.')
      setBusy('Downloading…')
      const fileKey = mode === 'link' ? p.k : await unwrapFileKeyWithPrivateKey(privateKey, p.w)
      const res = await readShared(p.r, p.g, {
        decryption: { symmetricKey: fileKey },
        onProgress: (msg) => log(`${p.n}: ${msg}`),
      })
      if (!res.decrypted) throw new Error('decryption failed')
      const saved = await saveBytes(res.data, p.n, p.m)
      if (saved === 'needs-tap') setReady(fileOf(res.data, p.n, p.m))
      else log(`shared file "${p.n}" downloaded.`)
      setBusy(null)
    } catch (err) {
      setError((err as Error).message)
      setBusy(null)
    }
  }

  return (
    <div className="app">
      <header className="header">
        <div className="brand">
          <Logo className="logo-mark" />
          <span className="brand-name">Drive</span>
          <span className="network-badge">shared file</span>
        </div>
        <button className="btn small" onClick={onExit}>
          Open my drive →
        </button>
      </header>
      <main className="main">
        <section className="share-card">
          <h2><Icon name="file" /> {p.n}</h2>
          <p className="muted">
            {fmtSize(p.z)} · {p.m} · shared via {mode === 'link' ? 'secret link' : 'encrypted link'}
            {p.x ? <> · {p.x < Date.now() ? 'ended' : 'opens until'} {new Date(p.x).toLocaleString()}</> : null}
          </p>
          {viaWallet && (
            <p className="muted">
              Shared with {shortHash(p.to)}. Your wallet signs a 0GDrive message to unlock it
              (no transaction, nothing sent on-chain) — not needed again on this device.
            </p>
          )}
          {mode === 'encrypted' && !viaWallet && (
            <div className="key-import-row">
              <input
                className="key-input"
                placeholder="recipient private key (0x…) to decrypt"
                value={keyInput}
                onChange={(e) => setKeyInput(e.target.value)}
              />
            </div>
          )}
          {error && <p className="error-text"><Icon name="alert" />{error}</p>}
          {ready ? (
            <button
              className="btn primary"
              onClick={() => void saveFile(ready).then((saved) => saved === 'shared' && log(`shared file "${p.n}" downloaded.`))}
            >
              <Icon name="download" /> Save {p.n}
            </button>
          ) : (
            <button
              className="btn primary"
              disabled={busy !== null || (mode === 'encrypted' && !viaWallet && !/^0x[0-9a-fA-F]{64}$/.test(keyInput.trim()))}
              onClick={() => void save()}
            >
              {busy ?? (viaWallet ? 'Unlock with wallet & download' : 'Download file')}
            </button>
          )}
          <p className="muted">
            Files are fetched from 0G Storage and decrypted in your browser.
            {mode === 'encrypted' && ' This share is key-wrapped — only the recipient can decrypt.'}
          </p>
        </section>
      </main>
      <footer className="footer">0GDrive · {NETWORK.chainName}</footer>
    </div>
  )
}

const MIN_PASSWORD = 12

/** A drive's key from its card's password wrap, found in the account the user signed in to by email. */
async function unlockWithPassword(
  signedIn: StorageSignIn,
  address: string,
  password: string,
  onUnlocking?: () => void
): Promise<{ masterKey: Uint8Array; card: AccountCard }> {
  const found = await lookupDriveIn(signedIn, address)
  if (!found || !('card' in found)) throw new Error('No drive of this address in that email’s 0G Storage account.')
  onUnlocking?.()
  return { masterKey: await unlockByPassword(found.card, password), card: found.card }
}

// ─── Main app ─────────────────────────────────────────────────────────

export default function App() {
  const [wallet, setWallet] = useState<WalletState | null>(null)
  const walletAddressRef = useRef<string | null>(null)
  const [reconnecting, setReconnecting] = useState(true)
  const [connecting, setConnecting] = useState(false)
  const [connectError, setConnectError] = useState<string | null>(null)
  const [walletMenu, setWalletMenu] = useState(false)
  const [masterKeyHex, setMasterKeyHex] = useState<string | null>(null)
  const [hasBackup, setHasBackup] = useState<boolean | null>(null)
  const [backupCheckError, setBackupCheckError] = useState<string | null>(null)
  const [restoreBusy, setRestoreBusy] = useState<string | null>(null)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [restorePassword, setRestorePassword] = useState('')
  const [showPasswordRestore, setShowPasswordRestore] = useState(false)
  /** whether the drive's card has a password wrap (null: unknown) */
  const [hasPassword, setHasPassword] = useState<boolean | null>(null)
  const [pwDialog, setPwDialog] = useState(false)
  const [pw1, setPw1] = useState('')
  const [pw2, setPw2] = useState('')
  const [pwError, setPwError] = useState<string | null>(null)
  /** the wallet whose signatures changed at setup: offered a password-only drive */
  const [unstableFor, setUnstableFor] = useState<string | null>(null)
  const [setupPw1, setSetupPw1] = useState('')
  const [setupPw2, setSetupPw2] = useState('')
  /** a password-only drive just set up: export its key file */
  const [keyFileNudge, setKeyFileNudge] = useState(false)
  /** drive opened with its recovery password, without the wallet: no writes */
  const [readOnly, setReadOnly] = useState(false)
  const readOnlyRef = useRef(false)
  const [lostOpen, setLostOpen] = useState(false)
  /** what emptying the account did (D55), for the start screen: kept over the reload that closes a password-opened drive */
  const [emptied, setEmptied] = useState<string | null>(() => {
    try {
      return sessionStorage.getItem(EMPTIED_KEY)
    } catch {
      return null
    }
  })
  // said once: not again on the next reload (removed here, not as it's read: that may run twice)
  useEffect(() => {
    try {
      sessionStorage.removeItem(EMPTIED_KEY)
    } catch {
      // no storage here
    }
  }, [])
  const [lostAddress, setLostAddress] = useState('')
  const [lostPassword, setLostPassword] = useState('')
  const [lostBusy, setLostBusy] = useState<string | null>(null)
  const [lostError, setLostError] = useState<string | null>(null)
  /** the drive as last loaded; `drive` (below) is what's shown: it with the changes not stored yet */
  const [loadedDrive, setDrive] = useState<DriveState | null>(null)
  const [currentPath, setCurrentPath] = useState('')
  const [view, setView] = useState<'drive' | 'trash' | 'categories'>('drive')
  /** the category shown in the Categories view */
  const [catSel, setCatSel] = useState<string | null>(null)
  /** files being put in a category (the dialog) */
  const [categorizeFor, setCategorizeFor] = useState<string[] | null>(null)
  /** a folder's files in sections by category (this browser's choice) */
  const [groupBy, setGroupBy] = useState(() => {
    try {
      return localStorage.getItem('0gdrive:group-by') === 'category'
    } catch {
      return false
    }
  })
  const [activities, setActivities] = useState<Activity[]>([])
  /** something running that the change queue doesn't run (a download, a sync, …) */
  const [busyText, setBusy] = useState<string | null>(null)
  const [addressCopied, setAddressCopied] = useState(false)
  const [queue, setQueue] = useState<QueueItem[]>([])
  const [dragOver, setDragOver] = useState(false)
  const [keyImport, setKeyImport] = useState('')
  /** the drive's card (its storage account, recovery wraps, sharing key); null: this wallet has no drive yet */
  const [card, setCard] = useState<AccountCard | null>(null)
  /** the drive's storage key's standing at 0G (serve, or stop and why); null: not registered; undefined: not read yet */
  const [standing, setStanding] = useState<Standing | null | undefined>(undefined)
  /** signed in to 0G Storage by email (this visit only): finds and sets up the drive on a new device */
  const [storageSignIn, setStorageSignIn] = useState<StorageSignIn | null>(null)
  /** no drive key on this device: the drive is found by signing in */
  const [needSignIn, setNeedSignIn] = useState(false)
  /** the signed-in account holds another wallet's drive */
  const [otherWallet, setOtherWallet] = useState<string | null>(null)
  const [accountCopied, setAccountCopied] = useState(false)
  /** before the drive exists: its account's standing (funded or not); null: unknown (not signed in, key not registered) */
  const [setupStanding, setSetupStanding] = useState<Standing | null | undefined>(undefined)
  /** the Add funds dialog (the sidebar's Storage) */
  const [fundsOpen, setFundsOpen] = useState(false)
  /** the account's balance, read by the drive's read-only key (D54); null: 0G hasn't read it yet; undefined: unread, or no key */
  const [accountBalance, setAccountBalance] = useState<ReturnType<typeof balanceWords> | undefined>(undefined)
  /** bumped to read the balance again now (a key registered, a top-up paid) */
  const [balanceTick, setBalanceTick] = useState(0)
  /** the out-of-funds banner closed (×): until the next open, or until the account serves again */
  const [stoppedBannerHidden, setStoppedBannerHidden] = useState(false)
  // serving again: a later stop shows the banner again
  useEffect(() => {
    if (standing?.verdict === 'serve') setStoppedBannerHidden(false)
  }, [standing])
  const [folded, setFolded] = useState<Set<string>>(loadFolded)
  const setSectionFolded = useCallback((id: string, fold: boolean) => {
    setFolded((prev) => {
      if (prev.has(id) === fold) return prev
      const next = new Set(prev)
      if (fold) next.add(id)
      else next.delete(id)
      try {
        localStorage.setItem(FOLDED_KEY, JSON.stringify([...next]))
      } catch {
        // storage blocked: folding lasts this visit
      }
      return next
    })
  }, [])
  const toggleSection = useCallback((id: string) => setSectionFolded(id, !folded.has(id)), [folded, setSectionFolded])
  const [shareFor, setShareFor] = useState<FileMeta | null>(null)
  const [renameFor, setRenameFor] = useState<RenameTarget | null>(null)
  /** an upload whose names are taken, waiting for Replace / Keep both / Skip / Cancel */
  const [dupAsk, setDupAsk] = useState<{ items: DupItem[]; taken: Set<string>; resolve: (c: DupChoice) => void } | null>(null)
  /** the names typed in that dialog, one per item */
  const [dupNames, setDupNames] = useState<string[]>([])
  const [renameTo, setRenameTo] = useState('')
  const [renameError, setRenameError] = useState<string | null>(null)
  const [moveFor, setMoveFor] = useState<MoveTarget | null>(null)
  const [moveDest, setMoveDest] = useState<string | null>(null)
  /** folders added with "New folder here", created by the move itself */
  const [movePending, setMovePending] = useState<string[]>([])
  const [moveNewName, setMoveNewName] = useState<string | null>(null)
  const [moveError, setMoveError] = useState<string | null>(null)
  /** a folder rename or move being stored: its dialog waits */
  const [folderSaving, setFolderSaving] = useState(false)
  const [previewFor, setPreviewFor] = useState<FileMeta | null>(null)
  const [shareLink, setShareLink] = useState<string | null>(null)
  const [shareBusy, setShareBusy] = useState<string | null>(null)
  /** how long a new share link opens the file, in days (D56) */
  const [shareDays, setShareDays] = useState<number>(SHARE_DAYS[0])
  const [shareError, setShareError] = useState<string | null>(null)
  const [shared, setShared] = useState<
    { mode: 'link' | 'encrypted'; payload: SharePayload | EncryptedSharePayload } | null
  >(null)
  const [expandedFolders, setExpandedFolders] = useState<string[]>([])
  const [crumbsOpen, setCrumbsOpen] = useState(false)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [navOpen, setNavOpen] = useState(false)
  const [assistOpen, setAssistOpen] = useState(false)
  const [layout, setLayout] = useState<'list' | 'grid'>(() => {
    try {
      return localStorage.getItem('0gdrive:layout') === 'grid' ? 'grid' : 'list'
    } catch {
      return 'list'
    }
  })
  const activityId = useRef(0)
  const storeRef = useRef<DriveStore | null>(null)
  const loadStored = useCallback(async () => (storeRef.current ? storeRef.current.loadDrive() : null), [])
  const changes = useChanges(loadedDrive, loadStored, setDrive)
  const drive = changes.drive
  /** anything running, a change being stored included: what isn't queued waits for it */
  const busy = busyText ?? changes.working
  /** the rename and move dialogs wait only for their own (folder) change */
  const dialogBusy = busyText !== null || folderSaving
  const { toast, show: showToast, close: closeToast } = useToast()
  const [theme, toggleTheme] = useTheme()

  const log = useCallback((msg: string, percent?: number) => {
    setActivities((prev) =>
      [{ id: ++activityId.current, ts: Date.now(), msg, percent }, ...prev].slice(0, 60)
    )
  }, [])

  // share link on load (scrub #s= / #e= fragments from browser history immediately)
  useEffect(() => {
    const applyHash = (hash: string) => {
      const parsed = parseShareLink(hash)
      if (/^#[se]=/.test(hash)) {
        history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
      }
      if (!parsed) return
      const p = parsed.payload
      if (
        !hasValidShareRootHashes(p.r) ||
        typeof p.n !== 'string' ||
        !p.n.trim() ||
        typeof p.z !== 'number' ||
        !Number.isFinite(p.z) ||
        p.z < 0
      ) {
        return
      }
      setShared({ mode: parsed.mode, payload: parsed.payload })
    }
    applyHash(window.location.hash)
    const onHash = () => applyHash(window.location.hash)
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  // expand tree ancestors when navigating into a deep folder
  useEffect(() => {
    setCrumbsOpen(false)
    if (currentPath === '') return
    const ancestors: string[] = []
    let p = ''
    for (const seg of currentPath.split('/')) {
      p = p ? p + '/' + seg : seg
      ancestors.push(p)
    }
    setExpandedFolders((prev) => [...new Set([...prev, ...ancestors])])
  }, [currentPath])

  /** a shared tree row unfolded into one row per folder (until the page is reloaded) */
  const [unfoldedChains, setUnfoldedChains] = useState<string[]>([])
  const unfoldChain = useCallback((paths: string[]) => {
    setUnfoldedChains((prev) => [...new Set([...prev, ...paths])])
    setExpandedFolders((prev) => [...new Set([...prev, ...paths])])
  }, [])

  const toggleFolder = useCallback((p: string) => {
    setExpandedFolders((prev) =>
      prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]
    )
  }, [])

  // selection doesn't survive navigation between folders/views
  useEffect(() => {
    setSelectedIds([])
  }, [currentPath, view])

  /** A change that couldn't be made: in Activity, with its error, and in a toast, in plain words. */
  const failed = useCallback(
    (what: string) => (err: Error) => {
      log(`${what}: ${err.message}`)
      showToast({ text: `${what}. Please try again.`, error: true })
    },
    [log, showToast]
  )

  /** The drive loaded again; false if that failed. */
  const reloadDrive = useCallback(async () => {
    const store = storeRef.current
    if (!store) return false
    setBusy('Syncing drive from chain…')
    try {
      setDrive(await store.loadDrive())
      return true
    } catch (err) {
      failed('Couldn’t sync your drive')(err as Error)
      return false
    } finally {
      setBusy(null)
    }
  }, [failed])

  /** The drive as its card says: found (or just set up) for this wallet, or none (null). */
  const adoptCard = useCallback((c: AccountCard | null) => {
    setCard(c)
    setHasBackup(c !== null)
    setHasPassword(c === null ? false : Boolean(c.wrappedUnderPassword))
  }, [])

  const refreshStanding = useCallback((masterKey: Uint8Array) => {
    standingOf(masterKey).then(setStanding, (err) => console.warn('[drive] standing', err))
  }, [])

  /**
   * The wallet's 0G in the header, read again. With `before`, read until it
   * differs (after a transaction: the RPC may still answer from before it),
   * for up to TX_SHOW_MS.
   */
  const refreshWalletBalance = useCallback(async (signer: WalletState['signer'], before?: string) => {
    const deadline = Date.now() + TX_SHOW_MS
    const { formatEther } = await import('ethers')
    for (;;) {
      const now = await signer.provider
        .getBalance(await signer.getAddress())
        .then(formatEther)
        .catch(() => null)
      if (now !== null) setWallet((w) => (w && w.signer === signer ? { ...w, balance: now } : w))
      if ((now !== null && (before === undefined || now !== before)) || Date.now() > deadline) return
      await new Promise((r) => setTimeout(r, 2000))
    }
  }, [])

  const initDrive = useCallback(
    async (signer: WalletState['signer'], masterKey: Uint8Array, address: string, driveCard: AccountCard | null) => {
      await openPendingSearch(address, masterKey)
      const store = new DriveStore(backendFor(masterKey, driveCard), { pendingSearch })
      storeRef.current = store
      refreshStanding(masterKey)
      setBusy('Loading drive from 0G…')
      try {
        setDrive(await store.loadDrive())
        log('Drive loaded from 0G Storage.')
      } catch (err) {
        log(`Drive load failed: ${(err as Error).message}`)
      } finally {
        setBusy(null)
      }
    },
    [log, refreshStanding]
  )

  const checkBackup = useCallback(
    async (address: string, signedIn: StorageSignIn | null = storageSignIn) => {
      setHasBackup(null)
      setBackupCheckError(null)
      setHasPassword(null)
      setOtherWallet(null)
      try {
        const local = getMasterKeyHex(address)
        // with the drive key here, its storage key lists the drive's own roots
        let found = null as Awaited<ReturnType<typeof lookupDriveIn>>
        let localKeyKnown = false
        if (local) {
          try {
            found = await lookupDriveByKey(address, hexToBytes(local))
            localKeyKnown = true
            // none of its own: the key may be left from an earlier setup, and the account hold the wallet's drive (D56)
            if (!found) found = await lookupDriveInAccountOf(address, hexToBytes(local))
          } catch (err) {
            // the key isn't registered: its setup stopped before that
            if (!isUnregistered(err)) throw err
          }
        }
        // else (or for a key whose setup never got that far) the email's account says
        if (!found && !localKeyKnown) {
          if (!signedIn) {
            setNeedSignIn(true)
            return
          }
          found = await lookupDriveIn(signedIn, address)
        }
        setNeedSignIn(false)
        if (found && 'other' in found) {
          // one drive per account: this email's is another wallet's
          setOtherWallet(found.other.wallet)
          adoptCard(null)
          setHasBackup(null)
          return
        }
        adoptCard(found?.card ?? null)
        // a key on this device for another drive (e.g. one replaced on another device): restore this one instead
        if (found && local && !keyMatches(hexToBytes(local), found.card)) {
          setMasterKeyHex(null)
          setRestoreError('The drive key on this device belongs to a different drive. Restore this wallet’s drive below.')
        }
      } catch (err) {
        // unknown is not "no drive": offering setup here could replace an existing drive
        setBackupCheckError((err as Error).message ?? String(err))
      }
    },
    [adoptCard, storageSignIn]
  )

  /** Signed in by email: find this wallet's drive in the account (or none yet). */
  const onStorageSignIn = useCallback(
    async (s: StorageSignIn) => {
      setStorageSignIn(s)
      log(`Signed in to 0G Storage as ${s.email}.`)
      if (wallet) await checkBackup(wallet.address, s)
    },
    [wallet, checkBackup, log]
  )

  const adoptWallet = useCallback(
    (state: WalletState) => {
      if (walletAddressRef.current && walletAddressRef.current.toLowerCase() !== state.address.toLowerCase()) {
        void clearStoredDriveSecrets()
      }
      walletAddressRef.current = state.address
      setWallet(state)
      setMasterKeyHex(getMasterKeyHex(state.address))
      log(`Connected ${shortHash(state.address)} · balance ${Number(state.balance).toFixed(4)} 0G`)
      void checkBackup(state.address)
    },
    [log, checkBackup]
  )

  const connect = useCallback(async () => {
    setConnectError(null)
    setConnecting(true)
    try {
      const state = await connectWallet(NETWORK)
      if (!state) return // picker dismissed
      adoptWallet(state)
    } catch (err) {
      const e = err as { code?: number | string; shortMessage?: string; message: string; error?: { message?: string } }
      log(`Wallet error: ${e.message}`)
      // closed the wallet's window or the WalletConnect dialog: nothing to report
      if (e.code !== 4001 && e.code !== 'ACTION_REJECTED') {
        // ethers wraps what it can't classify; the wallet's own words are inside
        setConnectError(`Couldn’t connect: ${e.error?.message ?? e.shortMessage ?? e.message}`)
      }
    } finally {
      setConnecting(false)
    }
  }, [log, adoptWallet])

  // keep the app's and the wallet's RPC connections open while connected
  const connected = wallet !== null && !readOnly
  useEffect(() => (connected ? keepConnectionsWarm(NETWORK, activeProvider) : undefined), [connected])

  // back into the last-used wallet without a click, if it still allows it
  useEffect(() => {
    // a wallet that never answers mustn't hold the start button
    const giveUp = setTimeout(() => setReconnecting(false), 10_000)
    reconnectWallet(NETWORK)
      .then((state) => {
        if (state && !readOnlyRef.current && !walletAddressRef.current) adoptWallet(state)
      })
      .catch((err) => console.warn('[wallet] reconnect failed', err))
      .finally(() => {
        clearTimeout(giveUp)
        setReconnecting(false)
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** Uploads or another action still running: say so before a reload drops them. */
  const confirmLeave = async (what: string) =>
    (busy === null && queue.every((q) => q.state === 'done' || q.state === 'error')) ||
    askConfirm({
      title: `${what} anyway?`,
      message: `Something is still in progress (${busy ?? 'uploads'}). It will stop.`,
      action: what,
      danger: true,
    })

  const switchAccount = useCallback(async () => {
    setWalletMenu(false)
    if (!wallet || !(await confirmLeave('Switch wallet'))) return
    try {
      await switchWallet(NETWORK, wallet.address)
    } catch (err) {
      log(`Wallet error: ${(err as Error).message}`)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet, busy, queue, log])

  useEffect(() => {
    if (!walletMenu) return
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !(e.target as Element).closest?.('.address-wrap')) setWalletMenu(false)
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', close)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', close)
    }
  }, [walletMenu])

  const disconnect = useCallback(async () => {
    setWalletMenu(false)
    if (!(await confirmLeave('Disconnect'))) return
    void disconnectWallet()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, queue])

  // the drive opens once its card is found and this device's key is its key
  useEffect(() => {
    if (wallet && masterKeyHex && card && keyMatches(hexToBytes(masterKeyHex), card) && !busy && !storeRef.current) {
      void initDrive(wallet.signer, hexToBytes(masterKeyHex), wallet.address, card)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet?.address, masterKeyHex, card])

  // The wallet's balance and the storage standing read again every
  // BALANCE_POLL_MS while this tab is shown (the wallet may spend outside
  // the drive; the account may run out, or be funded), and on coming back.
  const walletSigner = wallet?.signer
  useEffect(() => {
    const signer = walletSigner
    if (!signer || readOnly) return
    const read = () => {
      if (document.visibilityState !== 'visible') return
      void refreshWalletBalance(signer)
      if (masterKeyHex) refreshStanding(hexToBytes(masterKeyHex))
    }
    const timer = setInterval(read, BALANCE_POLL_MS)
    document.addEventListener('visibilitychange', read)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', read)
    }
  }, [walletSigner, readOnly, masterKeyHex, refreshWalletBalance, refreshStanding])

  // The account's balance on the page (D54): read by the drive's read-only
  // key, every ACCOUNT_BALANCE_POLL_MS while shown. No key (not registered
  // yet, or revoked) leaves it out until a sign-in registers one.
  const balanceAccount = standing?.accountId
  useEffect(() => {
    if (!masterKeyHex || !balanceAccount || readOnly) return setAccountBalance(undefined)
    const masterKey = hexToBytes(masterKeyHex)
    let stop = false
    let noKey = false
    const read = async () => {
      if (noKey || document.visibilityState !== 'visible') return
      try {
        const b = await balanceByKey(masterKey, balanceAccount)
        if (stop) return
        noKey = b === undefined
        setAccountBalance(noKey ? undefined : balanceWords(b!))
      } catch (err) {
        // the last balance stays: one failed read isn't a change
        console.warn('[drive] account balance', err)
      }
    }
    void read()
    const timer = setInterval(() => void read(), ACCOUNT_BALANCE_POLL_MS)
    document.addEventListener('visibilitychange', read)
    return () => {
      stop = true
      clearInterval(timer)
      document.removeEventListener('visibilitychange', read)
    }
  }, [masterKeyHex, balanceAccount, readOnly, balanceTick])

  // Signed in to the drive's own account: register its read-only key (once;
  // a live one is kept), then read the balance with it.
  const readKeyFor = useRef<StorageSignIn | null>(null)
  useEffect(() => {
    if (!storageSignIn || !masterKeyHex || readOnly || storageSignIn.account.id !== balanceAccount) return
    if (readKeyFor.current === storageSignIn) return
    readKeyFor.current = storageSignIn
    registerReadKey(storageSignIn, hexToBytes(masterKeyHex)).then(
      (slot) => {
        if (slot === null) log('The balance can’t be shown here: this drive’s read-only keys are all revoked.')
        setBalanceTick((t) => t + 1)
      },
      (err) => {
        readKeyFor.current = null
        console.warn('[drive] read-only key', err)
      }
    )
  }, [storageSignIn, masterKeyHex, readOnly, balanceAccount, log])

  // Before the drive exists: is its account funded? Read with the drive's
  // storage key when registered, else the sign-in's session key; again every
  // BALANCE_POLL_MS while shown (0G may fund it meanwhile). Create waits for
  // funds: a drive's first root can't be stored without them (D50).
  const onCreateScreen = !!wallet && !readOnly && !(masterKeyHex && card) && hasBackup === false && !otherWallet && !needSignIn
  const walletAddress = wallet?.address
  const readSetupStanding = useCallback(async () => {
    if (!walletAddress) return
    try {
      const local = getMasterKeyHex(walletAddress)
      let st = local ? await standingOf(hexToBytes(local)) : null
      if (!st && storageSignIn) st = await accountStanding(storageSignIn)
      setSetupStanding(st)
    } catch (err) {
      // unknown is not "unfunded": Create stays, and says so if it fails
      console.warn('[drive] account standing', err)
    }
  }, [walletAddress, storageSignIn])
  useEffect(() => {
    if (!onCreateScreen) {
      setSetupStanding(undefined)
      return
    }
    void readSetupStanding()
    const read = () => document.visibilityState === 'visible' && void readSetupStanding()
    const timer = setInterval(read, BALANCE_POLL_MS)
    document.addEventListener('visibilitychange', read)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', read)
    }
  }, [onCreateScreen, readSetupStanding])
  const setupStopped = setupStanding?.verdict === 'stop'

  // the Add funds dialog: Escape closes it wherever the focus is
  useEffect(() => {
    if (!fundsOpen) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setFundsOpen(false)
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [fundsOpen])
  /** focus a dialog as it opens (not on each render: that would take it from its fields) */
  const focusOnMount = useCallback((e: HTMLElement | null) => e?.focus(), [])

  useEffect(() => {
    const offChain = onChainChanged(() => window.location.reload())
    // another account in the wallet: start over in it (a fresh page is the
    // one reset that can't leave the previous account's state behind; it
    // reconnects quietly). The event also fires when a wallet first
    // connects — same account, nothing to do.
    const offAccounts = onAccountsChanged((accounts) => {
      if (readOnlyRef.current || !walletAddressRef.current) return
      if (accounts[0]?.toLowerCase() === walletAddressRef.current.toLowerCase()) return
      void clearStoredDriveSecrets().finally(() => {
        window.location.reload()
      })
    })
    return () => {
      offChain()
      offAccounts()
    }
  }, [log])

  /**
   * The drive key on this device (created now when there is none), its
   * storage key registered in the signed-in account. Without a sign-in, a
   * key already registered (an interrupted setup) is enough.
   */
  const keyForSetup = useCallback(async (address: string): Promise<string | null> => {
    if (!getMasterKeyHex(address)) createMasterKey(address)
    const keyHex = getMasterKeyHex(address)!
    if (storageSignIn) {
      setRestoreBusy('Registering your drive with 0G Storage…')
      await registerDriveKey(storageSignIn, hexToBytes(keyHex))
    } else if ((await standingOf(hexToBytes(keyHex))) === null) {
      setNeedSignIn(true)
      setRestoreError('Sign in to 0G Storage with your email first: your drive’s files belong to that account.')
      return null
    }
    // one drive per account: never a second beside the one there (D56)
    setRestoreBusy('Checking your 0G Storage account…')
    const there = await lookupDriveInAccountOf(address, hexToBytes(keyHex))
    if (there && 'other' in there) {
      setOtherWallet(there.other.wallet)
      adoptCard(null)
      return null
    }
    if (there && !keyMatches(hexToBytes(keyHex), there.card)) {
      adoptCard(there.card)
      setMasterKeyHex(null)
      setRestoreError('Your 0G Storage account already has this wallet’s drive. Restore it below; the key on this device was from an earlier setup.')
      return null
    }
    return keyHex
  }, [storageSignIn, adoptCard])

  /**
   * Set up this wallet's drive: its key registered with 0G Storage, then 3
   * signatures and the first root. Run again after an interruption, it
   * finishes.
   */
  const createDrive = useCallback(async () => {
    if (!wallet) return
    setRestoreBusy('Preparing…')
    setRestoreError(null)
    try {
      const keyHex = await keyForSetup(wallet.address)
      if (!keyHex) return
      const c = await setupDrive(wallet.signer, wallet.address, hexToBytes(keyHex), setRestoreBusy)
      setMasterKeyHex(keyHex)
      adoptCard(c)
      log('Drive created: recovery and share key (3 signatures).')
    } catch (err) {
      if (err instanceof UnstableSignatureError) setUnstableFor(wallet.address)
      setRestoreError((err as Error).message)
      log(`Drive setup failed: ${(err as Error).message}`)
    } finally {
      setRestoreBusy(null)
    }
  }, [wallet, log, adoptCard, keyForSetup])

  /**
   * For a wallet whose signatures change: the drive with its key locked to a
   * password only (D19): 1 signature, then the first root. No share key.
   */
  const createDriveWithPassword = useCallback(async () => {
    if (!wallet) return
    if (setupPw1.length < MIN_PASSWORD) {
      setRestoreError(`Use at least ${MIN_PASSWORD} characters — a few unrelated words is easiest to remember.`)
      return
    }
    if (setupPw1 !== setupPw2) {
      setRestoreError('The two passwords don’t match.')
      return
    }
    setRestoreBusy('Preparing…')
    setRestoreError(null)
    try {
      const keyHex = await keyForSetup(wallet.address)
      if (!keyHex) return
      const c = await setupDriveWithPassword(wallet.signer, wallet.address, hexToBytes(keyHex), setupPw1, setRestoreBusy)
      setMasterKeyHex(keyHex)
      adoptCard(c)
      setUnstableFor(null)
      setSetupPw1('')
      setSetupPw2('')
      setKeyFileNudge(true)
      log('Drive created with a recovery password (1 signature).')
    } catch (err) {
      setRestoreError((err as Error).message)
      log(`Drive setup failed: ${(err as Error).message}`)
    } finally {
      setRestoreBusy(null)
    }
  }, [wallet, setupPw1, setupPw2, log, adoptCard, keyForSetup])

  const restoreBySignature = useCallback(async () => {
    if (!wallet || !card) return
    setRestoreBusy('Waiting for signature…')
    setRestoreError(null)
    try {
      const masterKey = await unlockBySignature(wallet.signer, wallet.address, card)
      importMasterKey(wallet.address, bytesToHex(masterKey))
      setMasterKeyHex(bytesToHex(masterKey))
      log('Drive key restored with your wallet signature.')
    } catch (err) {
      setRestoreError((err as Error).message)
    } finally {
      setRestoreBusy(null)
    }
  }, [wallet, card, log])

  const restoreByPassword = useCallback(async () => {
    if (!wallet || !card || !restorePassword.trim()) return
    setRestoreBusy('Deriving key from password…')
    setRestoreError(null)
    try {
      const masterKey = await unlockByPassword(card, restorePassword)
      importMasterKey(wallet.address, bytesToHex(masterKey))
      setMasterKeyHex(bytesToHex(masterKey))
      log('Drive key restored via password.')
    } catch (err) {
      setRestoreError((err as Error).message)
    } finally {
      setRestoreBusy(null)
    }
  }, [wallet, card, restorePassword, log])

  const openPasswordDialog = useCallback(() => {
    setPw1('')
    setPw2('')
    setPwError(null)
    setPwDialog(true)
  }, [])

  /** A new password goes in the drive's card, stored with a new root: no wallet prompt. */
  const submitPassword = useCallback(async () => {
    const store = storeRef.current
    if (!wallet || !masterKeyHex || !card || !store) return
    if (pw1.length < MIN_PASSWORD) {
      setPwError(`Use at least ${MIN_PASSWORD} characters — a few unrelated words is easiest to remember.`)
      return
    }
    if (pw1 !== pw2) {
      setPwError('The two passwords don’t match.')
      return
    }
    setPwError(null)
    setRestoreBusy('Saving…')
    try {
      const next = await withPassword(card, hexToBytes(masterKeyHex), pw1)
      await (store.backend as V2Backend).saveCard(next)
      adoptCard(next)
      log(hasPassword ? 'Recovery password changed — the old one no longer works.' : 'Recovery password set.')
      setPwDialog(false)
      setPw1('')
      setPw2('')
    } catch (err) {
      setPwError((err as Error).message)
      log(`Set password failed: ${(err as Error).message}`)
    } finally {
      setRestoreBusy(null)
    }
  }, [wallet, masterKeyHex, card, pw1, pw2, hasPassword, log, adoptCard])

  /** Open someone's drive read-only from its address + recovery password (lost wallet). */
  const recoverWithoutWallet = useCallback(async () => {
    const address = lostAddress.trim()
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
      setLostError('Enter the wallet address the drive belongs to (0x…).')
      return
    }
    if (!storageSignIn) return
    setLostError(null)
    setLostBusy('Finding the drive…')
    try {
      const res = await unlockWithPassword(storageSignIn, address, lostPassword, () => setLostBusy('Unlocking…'))
      const { JsonRpcProvider, VoidSigner, formatEther, getAddress } = await import('ethers')
      const provider = new JsonRpcProvider(NETWORK.rpcUrl)
      const balance = await provider.getBalance(address).then(formatEther).catch(() => '0')
      readOnlyRef.current = true
      setReadOnly(true)
      setThumbSaving(false) // possibly not the owner's device
      storeRef.current = null
      setDrive(null)
      // reads only: a VoidSigner knows the address but can't send anything
      setWallet({
        address: getAddress(address),
        balance,
        chainId: NETWORK.chainId,
        signer: new VoidSigner(address, provider) as unknown as WalletState['signer'],
      })
      adoptCard(res.card)
      // kept in memory only: this may not be the owner's own device
      setMasterKeyHex(bytesToHex(res.masterKey))
      setLostPassword('')
      log(`Drive of ${shortHash(address)} opened read-only with its recovery password.`)
    } catch (err) {
      setLostError((err as Error).message)
    } finally {
      setLostBusy(null)
    }
  }, [lostAddress, lostPassword, storageSignIn, log, adoptCard])

  /**
   * Delete everything the account stores (D55): its cost stops, without the
   * drive's wallet. By the drive key (a drive opened with its password), or
   * by the email sign-in alone. Says what will go and asks first (typed);
   * a password-opened drive then closes.
   */
  const emptyAccount = useCallback(
    async (by: { masterKey: Uint8Array } | { signIn: StorageSignIn }) => {
      const step = 'masterKey' in by ? setBusy : setLostBusy
      const fail = (msg: string) => {
        log(msg)
        if (!('masterKey' in by)) setLostError(msg)
      }
      setEmptied(null)
      let files: { dataHash: string; fileSize: number }[]
      step('Reading what your account stores…')
      try {
        files = 'masterKey' in by ? await driveAccountFiles(by.masterKey) : await signedInAccountFiles(by.signIn)
      } catch (err) {
        return fail(`Couldn’t read what your account stores: ${(err as Error).message}`)
      } finally {
        step(null)
      }
      if (!files.length) {
        const words = 'Your 0G Storage account stores no files: it pays for nothing.'
        log(words)
        return setEmptied(words)
      }
      const bytes = files.reduce((n, f) => n + f.fileSize, 0)
      const typed = await askText({
        title: 'Delete everything in your account?',
        message:
          `All ${files.length} files your 0G Storage account stores (${fmtSize(bytes)}) are deleted: every file in the drive, ` +
          'its folders and trash, and the drive itself. What they cost stops. This can’t be undone: no one, 0G included, ' +
          'can get them back. Download anything you want to keep first.',
        action: 'Delete everything',
        danger: true,
        input: { label: 'Type DELETE to confirm', placeholder: 'DELETE', check: (v) => (v === 'DELETE' ? null : 'Type DELETE, in capitals.') },
      })
      if (typed !== 'DELETE') return
      const progress = (done: number, total: number) => step(`Deleting… ${done} of ${total}`)
      try {
        const r = 'masterKey' in by ? await emptyDriveAccount(by.masterKey, files, progress) : await emptySignedInAccount(by.signIn, files, progress)
        if (r.failed.length) return fail(`Deleted ${r.deleted} of ${files.length} files; ${r.failed.length} couldn’t be deleted. Try again to delete the rest.`)
        const words = `Deleted all ${r.deleted} files: your 0G Storage account no longer pays for them.`
        log(words)
        if (!('masterKey' in by)) return setEmptied(words)
        try {
          sessionStorage.setItem(EMPTIED_KEY, words)
        } catch {
          // no storage here: the start screen just won't say it
        }
        window.location.reload()
      } catch (err) {
        fail(`Deleting failed: ${(err as Error).message}`)
      } finally {
        step(null)
      }
    },
    [log]
  )

  const importKey = useCallback(() => {
    if (!wallet || !keyImport.trim()) return
    try {
      importMasterKey(wallet.address, keyImport.trim())
      setMasterKeyHex(getMasterKeyHex(wallet.address))
      setKeyImport('')
      log('Drive key imported.')
    } catch (err) {
      log(`Key import failed: ${(err as Error).message}`)
    }
  }, [wallet, keyImport, log])

  const downloadKeyBackup = useCallback(() => {
    if (!masterKeyHex) return
    const blob = new Blob(
      [`0GDrive master key\nAccount: ${wallet?.address}\nKey: ${masterKeyHex}\n\nKeep this safe — without it your encrypted files cannot be read.\n`],
      { type: 'text/plain' }
    )
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `0gdrive-key-${wallet?.address.slice(0, 10)}.txt`
    a.click()
    URL.revokeObjectURL(url)
    setKeyFileNudge(false)
  }, [masterKeyHex, wallet])

  // ─── Upload queue ───────────────────────────────────────────────────

  /**
   * Upload a batch: the files, then (when every one stored) the folder
   * listing them, as one change, with no wallet prompt (the storage
   * account signs, see v2drive.ts). If any file fails, the stored ones are
   * registered with a separate change instead.
   */
  const uploadBatched = useCallback(
    async (store: DriveStore, path: string, items: QueueItem[], files: File[], replace: string[]) => {
      if (!wallet || !masterKeyHex) return
      const n = files.length
      const setItem = (i: number, patch: Partial<QueueItem>) =>
        setQueue((q) => q.map((x) => (x.id === items[i].id ? { ...x, ...patch } : x)))
      const setAll = (patch: Partial<QueueItem>, only?: (i: number) => boolean) =>
        setQueue((q) =>
          q.map((x) => {
            const i = items.findIndex((it) => it.id === x.id)
            return i >= 0 && (!only || only(i)) ? { ...x, ...patch } : x
          })
        )

      // per-file key, thumbnail, and on-device search entry (in parallel
      // with hashing; awaited — time-boxed — just before the prompt)
      const prep: { fileKey: Uint8Array; wrappedKey: string; thumb?: string; mime: string; search: Promise<FileMeta['search']> }[] = []
      for (let i = 0; i < n; i++) {
        setItem(i, { state: 'uploading', message: 'preparing…' })
        const file = files[i]
        const mime = file.type || 'application/octet-stream'
        const thumb = await makeThumbnail(file, mime, file.name)
        const fileKey = generateFileKey()
        prep.push({
          fileKey,
          wrappedKey: await wrapFileKey(hexToBytes(masterKeyHex), fileKey),
          thumb,
          mime,
          search: smartSearchEnabled() ? indexFile(file, file.name, mime, thumb) : Promise.resolve(undefined),
        })
      }

      let metas: FileMeta[] = []
      const ids = files.map(() => 'f_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10))
      const timeout = (ms: number) => new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))
      // Search entries: a one-time model download may still be running —
      // wait for it (up to 3 min, progress shown) rather than store the
      // files unindexed; once models are ready, each entry gets ≤15 s.
      const awaitSearches = async () => {
        if (!smartSearchEnabled()) return prep.map(() => undefined)
        const started = Date.now()
        const photos = files.some((f) => isPhoto(f.type))
        if (modelsLoading(photos)) {
          // wait only while the download looks close to done; otherwise the
          // files go up now and background indexing catches them later
          const unsub = subscribeModelStatus((st) => {
            if (!st.loading) return
            setAll({
              state: 'uploading',
              percent: undefined,
              message: `waiting for ${describeModelStatus(st)} to index these files`,
            })
          })
          const worthWaiting = () => {
            const st = getModelStatus()
            const elapsed = Date.now() - started
            if (!st.loading || st.error || elapsed > 180_000) return false
            const eta = modelEta(st)
            if (eta === undefined) return elapsed < 30_000 // initializing, or no speed yet
            return elapsed < 8_000 || eta <= 90
          }
          while (worthWaiting()) await timeout(1000)
          unsub()
          if (modelsLoading(photos)) return prep.map(() => undefined)
        }
        const left = Math.max(5_000, Math.min(15_000, 195_000 - (Date.now() - started)))
        return Promise.all(prep.map((p) => Promise.race([p.search, timeout(left)])))
      }

      try {
        const res = await store.backend.uploadFiles(
          files.map((file, i) => ({ data: file, encryption: { type: 'aes256' as const, key: prep[i].fileKey } })),
          {
            onItemProgress: (i, phase, f) =>
              setItem(i, {
                percent: Math.min(99, Math.round(f * 100)),
                message: phase === 'hashing' ? 'hashing & encrypting…' : 'storing segments…',
              }),
            finalize: async (refs) => {
              // entries not ready within the time box are left out — the
              // background indexing (SmartSearch.tsx) picks them up later
              const searches = await timed('indexing', awaitSearches())
              metas = files.map((file, i) => ({
                id: ids[i],
                name: file.name,
                size: file.size,
                mime: prep[i].mime,
                uploadedAt: Date.now(),
                encryption: 'aes256',
                ...refs[i],
                wrappedKey: prep[i].wrappedKey,
                network: V2_RECORD_NETWORK,
                ...(prep[i].thumb ? { thumb: prep[i].thumb } : {}),
                ...(searches[i] ? { search: searches[i] } : {}),
              }))
              const records = await store.prepareFileRecords(path, metas, replace)
              // this device's unsaved search entries of other folders ride along (optional)
              return { records, extras: await store.searchSaveItems(records).catch(() => []) }
            },
            onItem: (i, phase, msg) => {
              if (i >= n) {
                // the manifest riding in the same transaction
                if (phase === 'uploading' || phase === 'sealing') {
                  setAll({ state: 'registering', message: 'saving to your drive (no approval needed)…', percent: undefined })
                }
                return
              }
              if (phase === 'uploading') setItem(i, { state: 'uploading', message: 'storing segments…' })
              else if (phase === 'sealing') setItem(i, { state: 'sealing', message: 'sealing on 0G…', percent: undefined })
              else if (phase === 'done') setItem(i, { state: 'done', message: 'stored — registering…', percent: undefined })
              else if (phase === 'error') setItem(i, { state: 'error', message: msg ?? 'failed' })
            },
          }
        )

        const okIdx = res.files.map((r, i) => (r.ok ? i : -1)).filter((i) => i >= 0)
        res.files.forEach((r, i) => {
          if (!r.ok) log(`${files[i].name} failed: ${storageRefusal(r.error) ?? r.error}`)
        })
        if (res.recordsStored) {
          setAll({ state: 'done', message: 'in your drive' }, (i) => okIdx.includes(i))
          log(`${n} file${n === 1 ? '' : 's'} stored in your drive.`)
        } else if (okIdx.length > 0) {
          // some files failed (or the batched record didn't store): register
          // the stored files with a normal manifest write
          setAll({ state: 'registering', message: 'saving to your drive…', percent: undefined }, (i) => okIdx.includes(i))
          const stored = okIdx.map((i) => {
            const r = res.files[i]
            return r.ok ? { ...metas[i], ...r.ref } : metas[i]
          })
          await store.putFileRecords(path, stored, replace)
          setAll({ state: 'done', message: 'in your drive' }, (i) => okIdx.includes(i))
        }
        await reloadDrive()
        refreshStanding(hexToBytes(masterKeyHex))
      } catch (err) {
        const msg = (err as Error).message
        // the files' records couldn't be saved (the files themselves stored)
        setAll({ state: 'error', message: msg, percent: undefined })
        log(`Upload failed: ${msg}`)
      }
    },
    [wallet, masterKeyHex, log, reloadDrive, refreshStanding]
  )

  /** Upload one dropped batch (already queued) into `path`. */
  const runUpload = useCallback(
    async (store: DriveStore, path: string, items: QueueItem[], files: File[], replace: string[]) => {
      if (!wallet || !masterKeyHex) return
      // a stopped account (not funded, a budget spent) refuses every upload: say so before sending anything
      if (standing?.verdict === 'stop') {
        const ids = new Set(items.map((i) => i.id))
        const why = standing.reason ? ` (${standing.reason})` : ''
        setQueue((q) => q.map((x) => (ids.has(x.id) ? { ...x, state: 'error', message: `your 0G Storage account can’t store files now${why}`, percent: undefined } : x)))
        const words = stoppedWords(standing)
        log(`Upload stopped: ${words.title} ${words.fundable ? 'Add funds (top of the page, or Storage in the sidebar).' : words.detail}`)
        setStoppedBannerHidden(false)
        return
      }
      await uploadBatched(store, path, items, files, replace)
    },
    [wallet, masterKeyHex, uploadBatched, standing, log]
  )

  // Drops never get lost: each one is queued immediately (target folder
  // captured now) and runs after the batches before it.
  const uploadChain = useRef<Promise<void>>(Promise.resolve())
  const uploadFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const store = storeRef.current
      if (!wallet || !store || !masterKeyHex) return
      const path = view === 'trash' ? '' : currentPath
      const picked = Array.from(fileList) // the input's FileList is reset right after

      // names already in the folder, still on their way there, or repeated
      // in this drop: ask what to do (names stay unique in a folder)
      const lower = (n: string) => n.toLowerCase()
      const existing = new Map((drive?.folders.get(path)?.files ?? []).map((f) => [lower(f.name), f]))
      const pending = new Set(
        queue.filter((q) => q.path === path && q.state !== 'done' && q.state !== 'error').map((q) => lower(q.name))
      )
      // the first file of each free name goes as is; the others clash
      const clashing: number[] = []
      const free = new Set<string>()
      picked.forEach((f, i) => {
        const k = lower(f.name)
        if (existing.has(k) || pending.has(k) || free.has(k)) clashing.push(i)
        else free.add(k)
      })
      let files = picked
      const replace: string[] = []
      if (clashing.length > 0) {
        const taken = new Set([...existing.keys(), ...pending, ...free])
        const suggested = new Set<string>()
        const replacing = new Set<string>()
        const items: DupItem[] = clashing.map((i) => {
          const name = picked[i].name
          const k = lower(name)
          const suggestion = uniqueName(name, new Set([...taken, ...suggested]))
          suggested.add(lower(suggestion))
          // one file per name can take an existing file's place
          const replaceable = existing.has(k) && !pending.has(k) && !replacing.has(k)
          if (replaceable) replacing.add(k)
          return { name, suggestion, replaceable }
        })
        setDupNames(items.map((it) => it.suggestion))
        const choice = await new Promise<DupChoice>((resolve) => setDupAsk({ items, taken, resolve }))
        setDupAsk(null)
        if (choice.kind === 'cancel') return
        files = picked.filter((_, i) => !clashing.includes(i))
        if (choice.kind === 'keep' || choice.kind === 'replace') {
          clashing.forEach((i, j) => {
            const f = picked[i]
            if (choice.kind === 'replace' && items[j].replaceable) {
              replace.push(existing.get(lower(f.name))!.id)
              files.push(f)
            } else {
              files.push(new File([f], choice.names[j], { type: f.type, lastModified: f.lastModified }))
            }
          })
        }
        if (files.length === 0) {
          log('Nothing uploaded: every file was skipped.')
          return
        }
      }

      const items: QueueItem[] = files.map((f) => ({
        id: 'q_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        name: f.name,
        path,
        size: f.size,
        state: 'queued',
        message: path ? `waiting · to ${path}` : 'waiting',
      }))
      setQueue((q) => [...q, ...items])
      uploadChain.current = uploadChain.current
        .then(() => runUpload(store, path, items, files, replace))
        .catch((err) => log(`Upload failed: ${(err as Error).message}`))
    },
    [wallet, masterKeyHex, currentPath, view, drive, queue, log, runUpload]
  )

  // ─── Download (owner) ───────────────────────────────────────────────

  const fileKeyFor = useCallback(
    async (meta: FileMeta): Promise<Uint8Array | null> => {
      if (!masterKeyHex) return null
      if (meta.wrappedKey) {
        try {
          return await unwrapFileKey(hexToBytes(masterKeyHex), meta.wrappedKey)
        } catch (err) {
          log(`Key unwrap failed for ${meta.name}: ${(err as Error).message}`)
          return null
        }
      }
      return hexToBytes(masterKeyHex) // pre-M3 legacy: master-key-encrypted
    },
    [masterKeyHex, log]
  )

  /** A drive file's bytes, read with the drive's storage key (also before the drive is open): its account pays (D56). */
  const readFile = useCallback(
    (meta: FileMeta, opts?: DownloadOpts) => {
      if (storeRef.current) return storeRef.current.backend.download(meta, opts)
      if (!masterKeyHex) return Promise.reject(new Error('Open your drive to read its files.'))
      return backendFor(hexToBytes(masterKeyHex)).download(meta, opts)
    },
    [masterKeyHex]
  )

  /** Download + decrypt a file into memory (preview, thumbnails, indexing).
   *  Single-fragment files are cached on this device as stored (encrypted)
   *  and decrypted after every read — see fileCache.ts. */
  const loadBytes = useCallback(
    async (meta: FileMeta, onProgress?: (msg: string, pct?: number) => void) => {
      const fileKey = meta.encryption === 'none' ? null : await fileKeyFor(meta)
      if (meta.encryption !== 'none' && !fileKey) throw new Error('cannot unwrap the file key')
      if (meta.rootHashes.length === 1 && meta.size <= FILE_CACHE_MAX_BYTES) {
        const raw = await cachedOrDownload(fileCacheKey(meta.rootHashes), async () =>
          (await readFile(meta, { onProgress })).data
        )
        if (!fileKey) return raw
        const { data, decrypted } = decryptDownloaded(raw, { symmetricKey: fileKey })
        if (!decrypted) throw new Error('decryption failed (wrong key?)')
        return data
      }
      const { data, decrypted } = await readFile(meta, {
        decryption: fileKey ? { symmetricKey: fileKey } : undefined,
        onProgress,
      })
      if (fileKey && !decrypted) throw new Error('decryption failed (wrong key?)')
      return data
    },
    [fileKeyFor, readFile]
  )

  /** After a save: on Chrome on iPhone, past the tap that asked for it, a Save button opens the share sheet. */
  const saved = useCallback(
    (result: Saved, data: Uint8Array, meta: FileMeta) => {
      if (result === 'needs-tap') {
        showToast({
          text: `${meta.name} is ready`,
          action: { label: 'Save', run: () => void saveFile(fileOf(data, meta.name, meta.mime)) },
          ms: 60_000,
        })
      } else log(result === 'cancelled' ? `${meta.name}: not saved.` : `${meta.name} downloaded.`)
    },
    [log, showToast]
  )

  const download = useCallback(
    async (meta: FileMeta) => {
      if (!wallet) return
      const fileKey = await fileKeyFor(meta)
      if (meta.encryption !== 'none' && !fileKey) return
      setBusy(`Downloading ${meta.name}…`)
      try {
        // streaming to disk when the browser supports it
        if (window.showSaveFilePicker) {
          const handle = await window.showSaveFilePicker({ suggestedName: meta.name })
          const writable = await handle.createWritable()
          let chain = Promise.resolve()
          await readFile(meta, {
            decryption:
              meta.encryption === 'none'
                ? undefined
                : { symmetricKey: fileKey! },
            onProgress: (msg, pct) => log(`${meta.name}: ${msg}`, pct),
            onPlainChunk: (chunk) => {
              chain = chain.then(() => writable.write(chunk))
            },
          })
          await chain
          await writable.close()
          log(`${meta.name} streamed to disk.`)
        } else {
          const { data, decrypted } = await readFile(meta, {
            decryption:
              meta.encryption === 'none'
                ? undefined
                : { symmetricKey: fileKey! },
            onProgress: (msg, pct) => log(`${meta.name}: ${msg}`, pct),
          })
          if (meta.encryption !== 'none' && !decrypted) {
            log(`${meta.name}: decryption failed (wrong key?) — saved ciphertext.`)
          }
          saved(await saveBytes(data, meta.name, meta.mime), data, meta)
        }
      } catch (err) {
        log(`${meta.name} download failed: ${(err as Error).message}`)
      } finally {
        setBusy(null)
      }
    },
    [wallet, fileKeyFor, log, readFile, saved]
  )

  // ─── Sharing ────────────────────────────────────────────────────────

  const openShare = useCallback((meta: FileMeta) => {
    setShareFor(meta)
    setShareLink(null)
    setShareError(null)
  }, [])

  const doShare = useCallback(async () => {
    if (!shareFor || !masterKeyHex) return
    setShareBusy('Preparing…')
    setShareError(null)
    setShareLink(null)
    try {
      const fileKey = await fileKeyFor(shareFor)
      if (!fileKey) throw new Error('cannot unwrap file key')
      const base = window.location.origin + window.location.pathname
      // the file is private to the account: the link carries a grant to read it (D56)
      const { grant, expiresAt } = await shareGrant(hexToBytes(masterKeyHex), shareFor.rootHashes, shareDays)

      // sharing to a wallet address is hidden since Storage v0.2.0 (D48):
      // a recipient's drive can't be found from their address any more
      const link = base + buildShareLink({
        v: 1, n: shareFor.name, m: shareFor.mime, z: shareFor.size,
        r: shareFor.rootHashes, q: [],
        k: bytesToHex(fileKey),
        g: grant, x: expiresAt,
      })
      setShareLink(link)
      log(`Share link created for ${shareFor.name}, open until ${new Date(expiresAt).toLocaleString()}.`)
    } catch (err) {
      setShareError((err as Error).message)
    } finally {
      setShareBusy(null)
    }
  }, [shareFor, masterKeyHex, fileKeyFor, log, shareDays])

  // ─── Drive ops (unchanged from M2) ───────────────────────────────────

  // Changes to files are shown at once and stored in the background, one
  // at a time (changes.ts); the toast says what was done, with Undo where
  // it can be undone. Folder changes go through the same queue but wait.

  const restoreFiles = useCallback(
    (metas: FileMeta[]) => {
      const store = storeRef.current
      if (!store || metas.length === 0) return
      const one = metas.length === 1 ? metas[0] : null
      const what = one ? one.name : `${metas.length} files`
      changes
        .add({
          label: `Restoring ${what}…`,
          shows: (d) => showRestored(d, metas),
          run: async () => {
            const renamed = await store.restoreRecords(metas.map((m) => m.id))
            if (one) {
              const where = one.originalPath || 'drive root'
              log(
                renamed.length > 0
                  ? `${one.name} restored to ${where} as “${renamed[0].to}”: a file named “${one.name}” is already there.`
                  : `${one.name} restored to ${where}.`
              )
            } else {
              log(`${what} restored.`)
              for (const r of renamed) log(`“${r.from}” restored as “${r.to}”: a file with its name is already in that folder.`)
            }
          },
          failed: failed(`Couldn’t restore ${what}`),
        })
        .done.catch(() => undefined)
      showToast({ text: `${what} restored` })
    },
    [changes, log, failed, showToast]
  )

  /** Files in folder `path` to trash, with Undo. */
  const trashFiles = useCallback(
    (path: string, metas: FileMeta[]) => {
      const store = storeRef.current
      if (!store || metas.length === 0) return
      const what = metas.length === 1 ? metas[0].name : `${metas.length} files`
      const queued = changes.add({
        label: `Moving ${what} to trash…`,
        shows: (d) => showTrashed(d, path, metas),
        run: async () => {
          await store.removeFileRecords(path, metas.map((m) => m.id), true)
          log(`${what} moved to trash.`)
        },
        failed: failed(`Couldn’t move ${what} to trash`),
      })
      queued.done.catch(() => undefined)
      showToast({
        text: `${what} moved to trash`,
        action: { label: 'Undo', run: () => queued.cancel() || restoreFiles(metas.map((m) => ({ ...m, originalPath: path }))) },
      })
    },
    [changes, log, failed, showToast, restoreFiles]
  )

  /** Files in trash deleted forever (asked first: there's no undo). */
  const deleteFiles = useCallback(
    (metas: FileMeta[], done: string) => {
      const store = storeRef.current
      if (!store || metas.length === 0) return
      const what = metas.length === 1 ? metas[0].name : `${metas.length} files`
      const ids = metas.map((m) => m.id)
      changes
        .add({
          label: `Deleting ${what}…`,
          shows: (d) => showDeleted(d, ids),
          run: async () => {
            await store.removeFileRecords(TRASH_PATH, ids, false)
            log(done)
          },
          failed: failed(`Couldn’t delete ${what}`),
        })
        .done.catch(() => undefined)
      showToast({ text: `${what} deleted forever` })
    },
    [changes, log, failed, showToast]
  )

  /** Files moved from folder `from` to `to`; `label` names them ("a.txt", "2 files"). */
  const moveFiles = useCallback(
    (from: string, metas: FileMeta[], to: string, label: string, undo = true) => {
      const store = storeRef.current
      if (!store || metas.length === 0) return
      const where = to === '' ? 'My drive' : to
      const queued = changes.add({
        label: `Moving ${label}…`,
        shows: (d) => showMoved(d, from, metas, to),
        run: async () => {
          await store.moveRecords(from, metas.map((m) => ({ id: m.id, to })), { refuseNameClash: true })
          log(`Moved ${label} to ${where}.`)
        },
        failed: failed(`Couldn’t move ${label}`),
      })
      queued.done.catch(() => undefined)
      showToast({
        text: `Moved ${label} to ${where}`,
        action: undo ? { label: 'Undo', run: () => queued.cancel() || moveFiles(to, metas, from, label, false) } : undefined,
      })
    },
    [changes, log, failed, showToast]
  )

  /** A file in folder `path` renamed. */
  const renameOne = useCallback(
    (path: string, meta: FileMeta, name: string, undo = true) => {
      const store = storeRef.current
      if (!store) return
      const queued = changes.add({
        label: `Renaming ${meta.name}…`,
        shows: (d) => showRenamed(d, path, meta.id, name),
        run: async () => {
          const search = await entryForRename(meta.search, name)
          await store.renameFile(path, meta.id, name, search)
          log(`Renamed ${meta.name} → ${name}.`)
        },
        failed: failed(`Couldn’t rename ${meta.name}`),
      })
      queued.done.catch(() => undefined)
      showToast({
        text: `Renamed to ${name}`,
        action: undo ? { label: 'Undo', run: () => queued.cancel() || renameOne(path, { ...meta, name }, meta.name, false) } : undefined,
      })
    },
    [changes, log, failed, showToast]
  )

  const trashFile = useCallback(
    async (meta: FileMeta) => {
      if (view !== 'trash') return trashFiles(currentPath, [meta])
      if (
        await askConfirm({
          title: `Delete “${meta.name}” forever?`,
          message: 'The file is deleted from 0G Storage; links you shared stop working.',
          action: 'Delete forever',
          danger: true,
        })
      )
        deleteFiles([meta], `${meta.name} deleted forever.`)
    },
    [currentPath, view, trashFiles, deleteFiles]
  )

  const openRename = useCallback((meta: FileMeta) => {
    setRenameFor({ kind: 'file', meta })
    setRenameTo(meta.name)
    setRenameError(null)
  }, [])

  const openFolderRename = useCallback((path: string) => {
    setRenameFor({ kind: 'folder', path })
    setRenameTo(baseName(path))
    setRenameError(null)
    setNavOpen(false)
  }, [])

  const submitRename = useCallback(async () => {
    const store = storeRef.current
    const target = renameFor
    if (!store || !target) return
    const name = renameTo.trim()
    const oldName = target.kind === 'file' ? target.meta.name : baseName(target.path)
    if (name === oldName) {
      setRenameFor(null)
      return
    }
    setRenameError(null)
    if (target.kind === 'file') {
      // checked in the dialog: shown at once
      setRenameFor(null)
      return renameOne(currentPath, target.meta, name)
    }
    setFolderSaving(true)
    try {
      let newPath = target.path
      await changes.add({
        label: `Renaming ${oldName}…`,
        run: async () => {
          newPath = await store.renameFolder(target.path, name)
          log(`Renamed folder ${target.path} → ${newPath}.`)
        },
      }).done
      // the open folder and expanded tree rows follow the new path
      const moved = (p: string) =>
        p === target.path ? newPath : p.startsWith(target.path + '/') ? newPath + p.slice(target.path.length) : p
      setCurrentPath(moved)
      setExpandedFolders((prev) => prev.map(moved))
      setRenameFor(null)
    } catch (err) {
      setRenameError((err as Error).message)
    } finally {
      setFolderSaving(false)
    }
  }, [renameFor, renameTo, currentPath, changes, log, renameOne])

  const restoreFile = useCallback((meta: FileMeta) => restoreFiles([meta]), [restoreFiles])

  // ─── Batch selection operations ──────────────────────────────────────

  const toggleSelected = useCallback((id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    )
  }, [])

  const openMove = useCallback((target: MoveTarget) => {
    setMoveFor(target)
    setMoveDest(null)
    setMovePending([])
    setMoveNewName(null)
    setMoveError(null)
    setNavOpen(false)
  }, [])

  const submitMove = useCallback(async () => {
    const store = storeRef.current
    const target = moveFor
    const dest = moveDest
    if (!store || !target || dest === null) return
    setMoveError(null)
    if (target.kind === 'files') {
      // a name already in the destination: said here, nothing moves
      const metas = (drive?.folders.get(target.from)?.files ?? []).filter((f) => target.ids.includes(f.id))
      const taken = new Set((drive?.folders.get(dest)?.files ?? []).map((f) => f.name.toLowerCase()))
      const clash = metas.find((f) => taken.has(f.name.toLowerCase()) || !taken.add(f.name.toLowerCase()))
      if (clash) return setMoveError(`There is already a file named "${clash.name}" in ${dest === '' ? 'My drive' : `"${dest}"`}.`)
      setMoveFor(null)
      setSelectedIds([])
      return moveFiles(target.from, metas, dest, target.label)
    }
    setFolderSaving(true)
    try {
      let newPath = target.path
      await changes.add({
        label: `Moving ${target.path}…`,
        run: async () => {
          newPath = await store.moveFolder(target.path, dest)
          log(`Moved folder ${target.path} → ${newPath}.`)
        },
      }).done
      // the open folder and expanded tree rows follow the new path
      const moved = (p: string) =>
        p === target.path ? newPath : p.startsWith(target.path + '/') ? newPath + p.slice(target.path.length) : p
      setCurrentPath(moved)
      setExpandedFolders((prev) => [...prev.map(moved), dest])
      setMoveFor(null)
    } catch (err) {
      setMoveError((err as Error).message)
    } finally {
      setFolderSaving(false)
    }
  }, [moveFor, moveDest, drive, changes, log, moveFiles])

  const trashSelected = useCallback(async () => {
    const path = view === 'trash' ? TRASH_PATH : currentPath
    const metas = ((path === TRASH_PATH ? drive?.trash : drive?.folders.get(path))?.files ?? []).filter((f) => selectedIds.includes(f.id))
    if (metas.length === 0) return
    const n = metas.length
    const files = `${n} file${n === 1 ? '' : 's'}`
    if (view !== 'trash') {
      setSelectedIds([])
      return trashFiles(path, metas)
    }
    if (
      !(await askConfirm({
        title: `Delete ${files} forever?`,
        message: `${n === 1 ? 'It is' : 'They are'} deleted from 0G Storage; links you shared stop working.`,
        action: 'Delete forever',
        danger: true,
      }))
    )
      return
    setSelectedIds([])
    deleteFiles(metas, `${files} deleted forever.`)
  }, [drive, selectedIds, currentPath, view, trashFiles, deleteFiles])

  /** Every file in trash deleted forever: one change, then their bytes on 0G. */
  const emptyTrash = useCallback(async () => {
    const metas = drive?.trash?.files ?? []
    if (metas.length === 0) return
    const files = `${metas.length} file${metas.length === 1 ? '' : 's'}`
    if (
      !(await askConfirm({
        title: `Empty trash: delete ${files} forever?`,
        message: 'They’re deleted from 0G Storage; links you shared stop working.',
        action: 'Empty trash',
        danger: true,
      }))
    )
      return
    setSelectedIds([])
    deleteFiles(metas, `Trash emptied: ${files} deleted forever.`)
  }, [drive, deleteFiles])

  // Housekeeping on the owner's device, once per drive opened, at a quiet
  // moment: trash past TRASH_DAYS deleted forever (one change, no wallet
  // prompt), and once a day, stored files nothing references deleted
  // (a deletion that failed, an upload whose change never stored: rent).
  const housekeepingFor = useRef<string | null>(null)
  const driveRef = useRef(drive)
  driveRef.current = drive
  const quietRef = useRef(true)
  quietRef.current = busy === null && queue.every((q) => q.state === 'done' || q.state === 'error')
  useEffect(() => {
    const store = storeRef.current
    const address = wallet?.address
    if (!drive || !store || !address || readOnly || housekeepingFor.current === address) return
    housekeepingFor.current = address
    const run = async () => {
      if (storeRef.current !== store) return // another drive since
      if (!quietRef.current) return void setTimeout(run, HOUSEKEEPING_AFTER_MS)
      const trashed = driveRef.current?.trash?.files ?? []
      if (trashed.some((f) => trashDaysLeft(f) === null || trashDaysLeft(f) === 0)) {
        if (!quietRef.current) return void setTimeout(run, HOUSEKEEPING_AFTER_MS)
        setBusy('Tidying trash…')
        try {
          const expired = await store.expireTrash()
          if (expired.length) log(`${expired.length} file${expired.length === 1 ? '' : 's'} in trash for over ${TRASH_DAYS} days deleted forever.`)
          setDrive(await store.loadDrive())
        } catch (err) {
          console.warn('[drive] trash expiry', err)
        } finally {
          setBusy(null)
        }
      }
      const sweptKey = `0gdrive:swept:${address.toLowerCase()}`
      let last = 0
      try {
        last = Number(localStorage.getItem(sweptKey) ?? 0)
      } catch {
        // storage blocked: sweep each visit
      }
      if (Date.now() - last < DAY_MS) return
      try {
        const n = await store.sweepLeftovers()
        try {
          localStorage.setItem(sweptKey, String(Date.now()))
        } catch {
          // as above
        }
        if (n) log(`${n} leftover file${n === 1 ? '' : 's'} on 0G that nothing in your drive used deleted (rent stopped).`)
      } catch (err) {
        console.warn('[drive] leftover sweep', err)
      }
    }
    setTimeout(run, HOUSEKEEPING_AFTER_MS)
  }, [drive, wallet?.address, readOnly, log])

  // Background sync: every BG_SYNC_MS while this tab is visible, and on
  // coming back to it, one quick check for a change made on another device
  // (one list request); only then the drive is reloaded, quietly, keeping
  // the open folder. Waits while something runs here or a dialog is open,
  // so nothing changes under an action.
  const syncingRef = useRef(false)
  const unappliedRef = useRef(false)
  const driveOpen = drive !== null
  useEffect(() => {
    if (!driveOpen) return
    const idle = () => quietRef.current && document.querySelector('.modal-backdrop') === null
    const check = async () => {
      const store = storeRef.current
      if (!store || syncingRef.current || document.visibilityState !== 'visible' || !idle()) return
      syncingRef.current = true
      try {
        // a change found while busy is still to show
        if (!(await store.changedElsewhere()) && !unappliedRef.current) return
        unappliedRef.current = true
        const next = await store.loadDrive()
        if (storeRef.current !== store || !idle()) return
        unappliedRef.current = false
        const before = driveRef.current
        setDrive(next)
        setCurrentPath((p) => followFolder(p, before, next))
        const ids = new Set([...next.folders.values(), next.trash].flatMap((f) => f?.files.map((r) => r.id) ?? []))
        setSelectedIds((sel) => sel.filter((id) => ids.has(id)))
        log('Updated with changes from another device.')
      } catch (err) {
        console.warn('[drive] background sync', err)
      } finally {
        syncingRef.current = false
      }
    }
    const timer = setInterval(() => void check(), BG_SYNC_MS)
    const onBack = () => document.visibilityState === 'visible' && void check()
    document.addEventListener('visibilitychange', onBack)
    window.addEventListener('focus', onBack)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onBack)
      window.removeEventListener('focus', onBack)
    }
  }, [driveOpen, log])

  const restoreSelected = useCallback(() => {
    const metas = (drive?.trash?.files ?? []).filter((f) => selectedIds.includes(f.id))
    setSelectedIds([])
    restoreFiles(metas)
  }, [drive, selectedIds, restoreFiles])

  const newFolder = useCallback(async () => {
    const store = storeRef.current
    if (!store) return
    const here = drive ? subFolders(drive, currentPath).map(baseName) : []
    const name = await askText({
      title: 'New folder',
      action: 'Create',
      input: {
        label: 'Folder name',
        placeholder: 'Folder name',
        check: (v) => {
          const clash = here.find((n) => n.toLowerCase() === v.toLowerCase())
          return folderNameProblem(v) ?? (clash ? `There is already a folder named “${clash}” here.` : null)
        },
      },
    })
    if (name === null) return
    const path = currentPath === '' ? name : currentPath + '/' + name
    changes
      .add({
        label: `Creating folder ${name}…`,
        run: async () => {
          await store.createFolder(path)
          log(`Folder ${path} created.`)
        },
        failed: failed(`Couldn’t create the folder ${name}`),
      })
      .done.catch(() => undefined)
  }, [currentPath, drive, changes, log, failed])

  const removeFolder = useCallback(
    async (path: string) => {
      const store = storeRef.current
      if (!store) return
      // count files in this folder and all descendants for the confirm
      const count =
        drive?.paths
          .filter((f) => f === path || f.startsWith(path + '/'))
          .reduce((n, f) => n + (drive.folders.get(f)?.files.length ?? 0), 0) ?? 0
      const msg =
        count > 0
          ? `Move "${path}" and ${count} file${count === 1 ? '' : 's'} to trash?`
          : `Delete the empty folder "${path}"?`
      if (!(await askConfirm({ title: msg, message: count > 0 ? 'You can restore the files from Trash.' : undefined, action: count > 0 ? 'Move to trash' : 'Delete', danger: count === 0 }))) return
      try {
        await changes.add({
          label: `Moving ${path} to trash…`,
          run: async () => {
            await store.trashFolder(path)
            log(`Folder ${path} moved to trash${count > 0 ? ` (${count} files)` : ''}.`)
          },
          failed: failed(`Couldn’t move ${path} to trash`),
        }).done
        if (currentPath === path || currentPath.startsWith(path + '/')) {
          setView('drive')
          setCurrentPath('')
        }
        showToast({ text: count > 0 ? `${path} moved to trash` : `${path} deleted` })
      } catch {
        // said by `failed`
      }
    },
    [drive, currentPath, changes, log, failed, showToast]
  )

  const uploading = queue.some((q) => q.state !== 'done' && q.state !== 'error')
  const smartReload = useCallback(async () => void (await reloadDrive()), [reloadDrive])
  const smart = useSmartDrive({
    drive, storeRef, currentPath, loadBytes, reloadDrive: smartReload, log, setBusy, readOnly,
    paused: busy !== null || uploading || previewFor !== null,
  })
  const cats = useCategories(drive, smart.enabled, !smart.model.loading && !smart.model.error)
  const suggestions = useSuggestions(cats)

  // ─── Categories (D35): what's made by hand, stored like any change ───

  const editCategories = useCallback(
    (label: string, edit: (c: DriveCategories) => DriveCategories, done: string, what: string) => {
      const store = storeRef.current
      if (!store) return
      const queued = changes.add({
        label,
        shows: (d) => ({ ...d, categories: edit(d.categories ?? emptyCategories()) }),
        run: () => store.updateCategories(edit),
        failed: failed(`Couldn’t ${what}`),
      })
      queued.done.catch(() => undefined)
      showToast({ text: done })
    },
    [changes, failed, showToast]
  )

  const ownNameProblem = useCallback(
    (name: string, except?: string) => {
      const n = name.trim().toLowerCase()
      if (!n) return 'Give it a name.'
      const own = drive?.categories?.own ?? []
      const taken = [...own.filter((c) => c.id !== except), ...TOPICS].some((c) => c.name.toLowerCase() === n)
      return taken ? 'There’s a tag with that name.' : null
    },
    [drive]
  )

  /** A new own category, with `fileIds` put in it; `grow`: kept from a suggestion, it grows by resemblance (D38). */
  const createCategory = useCallback(
    (name: string, fileIds: string[], grow?: boolean) => {
      const id = 'own:' + bytesToHex(crypto.getRandomValues(new Uint8Array(8)))
      const keep = new Set(cats?.files.keys() ?? [])
      const edit = (c: DriveCategories) => {
        const made = addOwn(id, name, grow)(c)
        return fileIds.length ? pin(fileIds, id, true, keep)(made) : made
      }
      editCategories(`Creating ${name}…`, edit, fileIds.length ? `Tagged with ${name}` : `${name} created`, `create ${name}`)
      setCatSel(id)
    },
    [cats, editCategories]
  )

  const newCategory = useCallback(async () => {
    const name = await askText({
      title: 'New tag',
      message: 'Files that fit its name get it from the on-device AI (with smart search on); you can also tag files by hand.',
      action: 'Create',
      input: { label: 'Name', placeholder: 'e.g. Blockchain', check: (v) => ownNameProblem(v) },
    })
    if (name) createCategory(name, [])
  }, [createCategory, ownNameProblem])

  const renameCategory = useCallback(
    async (c: Category) => {
      const name = await askText({
        title: 'Rename tag',
        action: 'Rename',
        input: { label: 'Name', value: c.name, check: (v) => (v.trim() === c.name ? 'That’s its name now.' : ownNameProblem(v, c.id)) },
      })
      if (name) editCategories(`Renaming ${c.name}…`, renameOwn(c.id, name), `Renamed to ${name}`, `rename ${c.name}`)
    },
    [editCategories, ownNameProblem]
  )

  const deleteCategory = useCallback(
    async (c: Category) => {
      const ok = await askConfirm({
        title: `Delete ${c.name}?`,
        message: 'Only the tag goes: its files stay where they are.',
        action: 'Delete tag',
        danger: true,
      })
      if (!ok) return
      editCategories(`Deleting ${c.name}…`, removeOwn(c.id), `${c.name} deleted`, `delete ${c.name}`)
      setCatSel(null)
    },
    [editCategories]
  )

  const putInCategory = useCallback(
    (fileIds: string[], id: string, name: string) => {
      const keep = new Set(cats?.files.keys() ?? [])
      const what = fileIds.length === 1 ? cats?.files.get(fileIds[0])?.meta.name ?? '1 file' : `${fileIds.length} files`
      editCategories(`Tagging ${what} with ${name}…`, pin(fileIds, id, true, keep), `Tagged ${what} with ${name}`, `tag ${what} with ${name}`)
    },
    [cats, editCategories]
  )

  const takeOutOfCategory = useCallback(
    (meta: FileMeta, c: Category) => {
      const keep = new Set(cats?.files.keys() ?? [])
      editCategories(`Removing the ${c.name} tag from ${meta.name}…`, pin([meta.id], c.id, false, keep), `Removed the ${c.name} tag from ${meta.name}`, `remove the ${c.name} tag from ${meta.name}`)
    },
    [cats, editCategories]
  )

  const chooseGroupBy = (on: boolean) => {
    setGroupBy(on)
    try {
      localStorage.setItem('0gdrive:group-by', on ? 'category' : 'none')
    } catch {
      // per-browser convenience only
    }
  }

  /** what the assistant may know about this drive: on/off facts only — no address, names or keys */
  const assistantStatus = (): DriveStatus => ({
    screen: drive ? 'drive' : 'start',
    walletConnected: !!wallet && !readOnly,
    network: `${NETWORK.chainName} (Storage V2)`,
    driveOpen: !!masterKeyHex,
    readOnly,
    recovery: hasBackup ? 'on' : hasBackup === false ? 'off' : wallet && !backupCheckError ? 'checking' : 'unknown',
    password: hasPassword ? 'set' : hasPassword === false ? 'not-set' : 'unknown',
    onDeviceAi: !smart.enabled ? 'off' : smart.model.loading ? 'loading' : smart.model.error ? 'error' : 'ready',
    view: view === 'trash' ? 'trash' : 'drive',
    uploading: queue.some((q) => q.state !== 'done' && q.state !== 'error'),
    // the storage account pays for the drive; stopped, it stores nothing
    lowBalance: !!wallet && !readOnly && standing?.verdict === 'stop',
  })
  // what the Security section still lacks, for its folded heading (the rows' own words)
  const securityGaps: string[] = []
  if (hasPassword === false) securityGaps.push('Password not set')

  const showForAssistant = (target: string) =>
    highlight(target, (sidebar, section) => {
      if (target === 'lost-wallet') setLostOpen(true)
      if (section) setSectionFolded(section, false)
      if (isNarrow()) {
        // on a phone the panel covers the page: get out of the way
        setAssistOpen(false)
        if (sidebar) setNavOpen(true)
      }
    })

  // the mobile drawer closes once the user has navigated somewhere
  useEffect(() => {
    setNavOpen(false)
  }, [view, currentPath])

  useEffect(() => {
    if (!navOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setNavOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [navOpen])

  // ─── Render ─────────────────────────────────────────────────────────

  if (shared) {
    return (
      <ShareView
        mode={shared.mode}
        payload={shared.payload}
        onExit={() => {
          window.location.hash = ''
          setShared(null)
        }}
        log={log}
      />
    )
  }

  const pathSegments = currentPath === '' ? [] : currentPath.split('/')
  /** a deep path shows My drive / … / its last two folders until … is clicked */
  const crumbsHidden = !crumbsOpen && pathSegments.length > CRUMBS_SHOWN + 1 ? pathSegments.length - CRUMBS_SHOWN : 0
  const chooseLayout = (l: 'list' | 'grid') => {
    setLayout(l)
    try {
      localStorage.setItem('0gdrive:layout', l)
    } catch {
      // per-browser convenience only
    }
  }

  const fileActions = (f: FileMeta) =>
    view === 'trash' ? (
      <>
        <button className="btn small" disabled={busyText !== null} onClick={() => restoreFile(f)} title="Restore" aria-label="Restore">
          <ActionLabel icon="restore" />
        </button>
        <button className="btn small danger" disabled={busyText !== null} onClick={() => trashFile(f)} title="Delete forever" aria-label="Delete forever">
          <ActionLabel icon="close" />
        </button>
      </>
    ) : (
      <>
        <button className="btn small" disabled={busyText !== null} onClick={() => download(f)} title="Download" aria-label="Download">
          <ActionLabel icon="download" />
        </button>
        <button
          className="btn small"
          disabled={busyText !== null || !f.wrappedKey}
          title={f.wrappedKey ? 'Share this file' : 'Legacy file — re-upload to enable sharing'}
          onClick={() => openShare(f)}
          aria-label="Share"
        >
          <ActionLabel icon="share" />
        </button>
        {!readOnly && (
          <button className="btn small" disabled={busyText !== null} title="Move to…" aria-label="Move to…"
            onClick={() => openMove({ kind: 'files', ids: [f.id], from: currentPath, label: f.name })}>
            <ActionLabel icon="move" />
          </button>
        )}
        {!readOnly && (
          <button className="btn small" disabled={busyText !== null} onClick={() => openRename(f)} title="Rename" aria-label="Rename">
            <ActionLabel icon="rename" />
          </button>
        )}
        <button className="btn small danger" disabled={busyText !== null} onClick={() => trashFile(f)} title="Move to trash" aria-label="Move to trash">
          <ActionLabel icon="trash" />
        </button>
      </>
    )

  const shownFiles =
    view === 'trash'
      ? drive?.trash?.files ?? []
      : view === 'categories'
        ? []
        : drive?.folders.get(currentPath)?.files ?? []
  /** the folder's own subfolders, shown before its files */
  const shownFolders = view === 'drive' && drive ? subFolders(drive, currentPath) : []
  const folderSummary = (path: string) => {
    const folders = drive ? subFolders(drive, path).length : 0
    const files = drive?.folders.get(path)?.files.length ?? 0
    const parts = [
      folders > 0 && `${folders} folder${folders === 1 ? '' : 's'}`,
      (files > 0 || folders === 0) && `${files} file${files === 1 ? '' : 's'}`,
    ].filter(Boolean)
    return parts.join(' · ')
  }
  const folderActions = (path: string) => (
    <>
      <button className="btn small" disabled={busy !== null || readOnly} onClick={() => openFolderRename(path)} title="Rename folder" aria-label="Rename folder">
        <ActionLabel icon="rename" />
      </button>
      <button className="btn small" disabled={busy !== null || readOnly} onClick={() => openMove({ kind: 'folder', path })} title="Move folder" aria-label="Move folder">
        <ActionLabel icon="move" />
      </button>
      <button className="btn small danger" disabled={busy !== null} onClick={() => void removeFolder(path)} title="Move folder (and contents) to trash" aria-label="Trash folder">
        <ActionLabel icon="trash" />
      </button>
    </>
  )
  const openFolder = (path: string) => setCurrentPath(path)
  const folderBlock =
    shownFolders.length === 0 ? null : layout === 'grid' ? (
      <div className="folder-grid" aria-label="Folders">
        {shownFolders.map((p) => (
          <div key={p} className="folder-tile">
            <button className="folder-open" onClick={() => openFolder(p)} title={p}>
              <FolderGlyph />
              <span className="folder-text">
                <span className="folder-name">{baseName(p)}</span>
                <span className="folder-meta muted">{folderSummary(p)}</span>
              </span>
            </button>
            <div className="folder-acts">{folderActions(p)}</div>
          </div>
        ))}
      </div>
    ) : (
      <div className="folder-list" aria-label="Folders">
        {shownFolders.map((p) => (
          <div key={p} className="folder-row">
            <button className="folder-open" onClick={() => openFolder(p)} title={p}>
              <FolderGlyph />
              <span className="folder-text">
                <span className="folder-name">{baseName(p)}</span>
                <span className="folder-meta muted">{folderSummary(p)}</span>
              </span>
            </button>
            <div className="folder-acts row-actions">{folderActions(p)}</div>
          </div>
        ))}
      </div>
    )
  /** the folder's files in sections by category, when chosen */
  const sections = view === 'drive' && groupBy && cats && shownFiles.length > 0 ? sectionsOf(shownFiles, cats.grouping) : null
  const renderTile = (f: FileMeta) => {
    const selected = selectedIds.includes(f.id)
    const previewable = canPreview(f)
    return (
      <div key={f.id} className={`tile${selected ? ' tile-selected' : ''}`}>
        <button
          className="tile-media"
          onClick={() => (previewable ? setPreviewFor(f) : toggleSelected(f.id))}
          title={previewable ? `Preview ${f.name}` : f.name}
        >
          <FileThumb
            meta={f}
            load={loadBytes}
            className="tile-thumb"
            hiRes
            fallback={<span className="tile-icon"><FileIcon meta={f} large /></span>}
          />
          {f.mime.startsWith('video/') && <span className="tile-badge" aria-hidden="true"><Icon name="play" /></span>}
        </button>
        <input
          type="checkbox"
          className="tile-check"
          checked={selected}
          onChange={() => toggleSelected(f.id)}
          aria-label={`select ${f.name}`}
        />
        <div className="tile-info">
          <span className="tile-name" title={f.name}>{f.name}</span>
          <span className="tile-meta muted">
            {fmtSize(f.size)} · {(view === 'trash' && trashNote(f)) || fmtDate(f.uploadedAt)}
          </span>
        </div>
        <div className="tile-actions">{fileActions(f)}</div>
      </div>
    )
  }

  const renderRow = (f: FileMeta) => (
    <tr key={f.id} className={selectedIds.includes(f.id) ? 'row-selected' : ''}>
      <td className="td-check">
        <input
          type="checkbox"
          checked={selectedIds.includes(f.id)}
          onChange={() => toggleSelected(f.id)}
          aria-label={`select ${f.name}`}
        />
      </td>
      <td className="fname">
        <FileThumb meta={f} load={loadBytes} fallback={<FileIcon meta={f} />} />
        <span className="fname-text">
          {canPreview(f) ? (
            <button className="fname-btn" onClick={() => setPreviewFor(f)} title="Preview">
              {f.name}
            </button>
          ) : (
            f.name
          )}
          {view === 'trash' && trashNote(f) && (
            <span className="muted"> ({trashNote(f)})</span>
          )}
          <span className="fname-sub muted">
            {fmtSize(f.size)} · {fmtDate(f.uploadedAt)}
          </span>
        </span>
      </td>
      <td className="col-wide">{fmtSize(f.size)}</td>
      <td className="col-wide">{fmtDate(f.uploadedAt)}</td>
      <td className="col-wide">
        <span title={f.rootHashes[0]}>{shortHash(f.rootHashes[0])}</span>
      </td>
      <td className="row-actions">{fileActions(f)}</td>
    </tr>
  )

  const toggleAll = () =>
    setSelectedIds(selectedIds.length === shownFiles.length ? [] : shownFiles.map((f) => f.id))

  return (
    <div className="app">
      <div className={`progress-line${busy !== null ? ' on' : ''}`} role="progressbar" aria-hidden={busy === null} aria-label={busy ?? undefined} />
      <Toast
        toast={toast}
        onClose={closeToast}
        onDetails={() => document.querySelector('.activity')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
      />
      <header className="header">
        <div className="brand">
          {drive && (
            <button
              className="nav-toggle"
              onClick={() => setNavOpen((o) => !o)}
              aria-label="Folders and settings"
              aria-expanded={navOpen}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" /></svg>
            </button>
          )}
          <Logo className="logo-mark" />
          <span className="brand-name">Drive</span>
          <span className="network-badge">
            {NETWORK.chainName} · Storage V2
          </span>
        </div>
        <div className="header-right">
          {readOnly && (
            <>
              <span className="network-badge ro-badge" title="Opened with the recovery password — no wallet connected">
                read-only
              </span>
              <button className="btn small" onClick={() => window.location.reload()} title="Close this drive (its key is not kept on this device)">
                Exit
              </button>
            </>
          )}
          {wallet && !readOnly && (
            <span className="balance" title={`${wallet.balance} 0G`}>
              <span className="balance-label">Balance: </span>
              {Number(wallet.balance).toFixed(4)} 0G
            </span>
          )}
          {wallet ? (
            <span className="address-wrap">
            <span className="address" title={wallet.address}>
              {shortHash(wallet.address)}
              <button
                className="copy-btn"
                onClick={() => {
                  void navigator.clipboard.writeText(wallet.address).then(() => {
                    setAddressCopied(true)
                    setTimeout(() => setAddressCopied(false), 1500)
                  })
                }}
                title={addressCopied ? 'Copied' : 'Copy address'}
                aria-label={addressCopied ? 'Address copied' : 'Copy wallet address'}
              >
                {addressCopied ? (
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
                ) : (
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <rect x="8" y="8" width="12" height="12" rx="2" />
                    <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
                  </svg>
                )}
              </button>
              {!readOnly && (
                <button
                  className="copy-btn wallet-menu-btn"
                  onClick={() => setWalletMenu((o) => !o)}
                  title="Switch wallet or disconnect"
                  aria-label="Wallet menu"
                  aria-haspopup="menu"
                  aria-expanded={walletMenu}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
                </button>
              )}
            </span>
            {walletMenu && (
              <div className="wallet-menu" role="menu">
                {/* phones: the header has no room for these (style.css) */}
                <div className="wallet-menu-balance">Wallet balance: {Number(wallet.balance).toFixed(4)} 0G</div>
                <button role="menuitem" className="wallet-menu-theme" onClick={() => { toggleTheme(); setWalletMenu(false) }}>
                  <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
                  {theme === 'dark' ? 'Light theme' : 'Dark theme'}
                </button>
                <button role="menuitem" onClick={() => void switchAccount()}>
                  Switch wallet or account
                </button>
                <button role="menuitem" className="danger" onClick={disconnect}>
                  Disconnect
                </button>
              </div>
            )}
            </span>
          ) : (
            <button className="btn primary" onClick={connect} disabled={reconnecting} data-guide="connect">
              {reconnecting ? 'Connecting…' : 'Connect wallet'}
            </button>
          )}
          <button
            className={`btn small ghost icon-only theme-switch${wallet && !readOnly ? ' in-menu-on-phones' : ''}`}
            onClick={toggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            title={theme === 'dark' ? 'Light theme' : 'Dark theme'}
          >
            <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
          </button>
        </div>
      </header>

      {!hasExtension() && !isTouchDevice() && (
        <div className="banner warn">
          No Ethereum wallet detected. Install a wallet extension such as <strong>MetaMask</strong> or{' '}
          <strong>Rabby</strong> to use 0GDrive{hasWallet() ? ', or connect the wallet app on your phone with WalletConnect' : ''}.
        </div>
      )}

      {!wallet && (
        <div className="banner key lost-wallet">
          {!lostOpen ? (
            <div>
              Lost access to your wallet?{' '}
              <button className="link" onClick={() => setLostOpen(true)}>
                Open your drive with its recovery password
              </button>
            </div>
          ) : (
            <div>
              <strong>Open a drive with its recovery password.</strong> Read-only: browse,
              preview and download your files, and delete them to stop paying for them. No
              wallet needed, nothing sent on-chain.
              {!storageSignIn ? (
                <>
                  <p className="muted">First sign in to 0G Storage with the email your drive was set up with.</p>
                  <StorageSignInForm onSignedIn={(s) => setStorageSignIn(s)} />
                  <div className="banner-actions">
                    <button className="btn" type="button" onClick={() => { setLostOpen(false); setLostError(null) }}>
                      Cancel
                    </button>
                  </div>
                </>
              ) : (
              <form
                className="banner-actions"
                onSubmit={(e) => {
                  e.preventDefault()
                  void recoverWithoutWallet()
                }}
              >
                <input
                  className="key-input"
                  placeholder="drive's wallet address 0x…"
                  value={lostAddress}
                  onChange={(e) => setLostAddress(e.target.value)}
                  autoComplete="off"
                />
                <input
                  className="key-input"
                  type="password"
                  placeholder="recovery password"
                  value={lostPassword}
                  onChange={(e) => setLostPassword(e.target.value)}
                  autoComplete="current-password"
                />
                <button className="btn primary" type="submit" disabled={lostBusy !== null || !lostAddress.trim() || !lostPassword}>
                  {lostBusy ?? 'Open drive'}
                </button>
                <button className="btn" type="button" onClick={() => { setLostOpen(false); setLostError(null) }}>
                  Cancel
                </button>
              </form>
              )}
              {storageSignIn && (
                <p className="muted lost-empty">
                  No password, or nothing worth keeping? Your account keeps paying for the files until
                  they’re deleted.{' '}
                  <button className="link" disabled={lostBusy !== null} onClick={() => void emptyAccount({ signIn: storageSignIn })}>
                    Delete everything in this account
                  </button>{' '}
                  (no wallet or password needed).
                  {lostBusy && <span className="lost-step" role="status"> {lostBusy}</span>}
                </p>
              )}
              {lostError && <p className="error-text"><Icon name="alert" />{lostError}</p>}
            </div>
          )}
          {emptied && <p className="lost-emptied" role="status"><Icon name="check" />{emptied}</p>}
        </div>
      )}

      {readOnly && (
        <div className="banner">
          <strong>Read-only.</strong> This drive was opened with its recovery password: you can
          browse, preview, download and share files, and delete them (to trash, then forever) so
          your account stops paying for them. Uploading or changing anything else needs the
          drive’s wallet. Export the key file from the sidebar to keep a copy of the drive key.
          {masterKeyHex && (
            <div className="banner-actions">
              <button className="btn danger" disabled={busy !== null} onClick={() => void emptyAccount({ masterKey: hexToBytes(masterKeyHex) })}>
                Delete everything…
              </button>
            </div>
          )}
        </div>
      )}

      {wallet && !readOnly && !(masterKeyHex && card) && (
        <div className="banner key">
          {hasBackup === null && backupCheckError ? (
            <div>
              <strong>Couldn't check for an existing drive.</strong> 0G Storage didn’t
              answer ({backupCheckError}). Retry before creating a new drive —
              a new drive would not open an existing one.
              <div className="banner-actions">
                <button className="btn primary" onClick={() => wallet && void checkBackup(wallet.address)}>
                  Retry
                </button>
              </div>
            </div>
          ) : otherWallet ? (
            <div>
              <strong>This email’s 0G Storage account has another wallet’s drive</strong> (
              {shortHash(otherWallet)}). Connect that wallet to open it, or sign in with another
              email to make a drive for this wallet.
              <StorageSignInForm onSignedIn={onStorageSignIn} />
            </div>
          ) : needSignIn ? (
            <div>
              <strong>Sign in to 0G Storage.</strong> Your drive’s files are kept by your account
              at 0G, which pays for the space they take. Enter your email: we’ll find your drive, or
              set up a new one.
              <StorageSignInForm onSignedIn={onStorageSignIn} />
              {restoreError && <p className="error-text"><Icon name="alert" />{restoreError}</p>}
              <details>
                <summary className="muted">advanced: import a key file</summary>
                <div className="banner-actions">
                  <input
                    className="key-input"
                    placeholder="paste 0x… backup key"
                    value={keyImport}
                    onChange={(e) => setKeyImport(e.target.value)}
                  />
                  <button className="btn" onClick={importKey}>Import</button>
                </div>
              </details>
            </div>
          ) : hasBackup === null ? (
            <div>
              <strong>Looking for your drive…</strong>
            </div>
          ) : hasBackup && card && !card.wrappedUnderSignature ? (
            <div>
              <strong>This wallet has a drive on 0G, locked with a recovery password.</strong> Enter
              it to open the drive on this device, or import its key file.
              <form
                className="banner-actions"
                onSubmit={(e) => {
                  e.preventDefault()
                  void restoreByPassword()
                }}
              >
                <input
                  className="key-input"
                  placeholder="recovery password"
                  type="password"
                  value={restorePassword}
                  onChange={(e) => setRestorePassword(e.target.value)}
                  autoComplete="current-password"
                />
                <button className="btn primary" type="submit" disabled={restoreBusy !== null || !restorePassword.trim()}>
                  {restoreBusy ?? 'Restore my drive'}
                </button>
              </form>
              {restoreError && <p className="error-text"><Icon name="alert" />{restoreError}</p>}
              <details>
                <summary className="muted">advanced: import a key file</summary>
                <div className="banner-actions">
                  <input
                    className="key-input"
                    placeholder="paste 0x… backup key"
                    value={keyImport}
                    onChange={(e) => setKeyImport(e.target.value)}
                  />
                  <button className="btn" onClick={importKey}>Import</button>
                </div>
              </details>
            </div>
          ) : hasBackup ? (
            <div>
              <strong>This wallet has a drive on 0G.</strong> Restore it on this device with one
              wallet signature — no files, no passwords needed.
              <div className="banner-actions">
                <button className="btn primary" disabled={restoreBusy !== null} onClick={restoreBySignature}>
                  {restoreBusy ?? 'Restore my drive'}
                </button>
                <button
                  className="btn"
                  onClick={() => setShowPasswordRestore(!showPasswordRestore)}
                >
                  Use password instead
                </button>
              </div>
              {showPasswordRestore && (
                <div className="banner-actions">
                  <input
                    className="key-input"
                    placeholder="recovery password"
                    type="password"
                    value={restorePassword}
                    onChange={(e) => setRestorePassword(e.target.value)}
                  />
                  <button className="btn" disabled={restoreBusy !== null || !restorePassword.trim()} onClick={restoreByPassword}>
                    Restore
                  </button>
                </div>
              )}
              {restoreError && <p className="error-text"><Icon name="alert" />{restoreError}</p>}
              <details>
                <summary className="muted">advanced: import a key file</summary>
                <div className="banner-actions">
                  <input
                    className="key-input"
                    placeholder="paste 0x… backup key"
                    value={keyImport}
                    onChange={(e) => setKeyImport(e.target.value)}
                  />
                  <button className="btn" onClick={importKey}>Import</button>
                </div>
              </details>
            </div>
          ) : (
            <div>
              <strong>{masterKeyHex ? 'Finish creating your drive.' : 'Create your drive.'}</strong> A key is
              generated in this browser; files are encrypted with it before ever leaving your device.
              Setup asks your wallet for 3 signatures (recovery and sharing, then linking your wallet to
              your drive). Your files are kept by your 0G Storage account
              {storageSignIn ? <> ({storageSignIn.email})</> : null}, which pays for the space they take.
              {setupStanding?.verdict === 'stop' && (
                <div className="setup-funds">
                  {setupStanding.reason === 'no_funds' || setupStanding.reason === 'runway' ? (
                    <>
                      <p>
                        <strong>Your 0G Storage account has no funds yet.</strong> Add funds, then create your drive.
                      </p>
                      <AccountFunds
                        accountId={setupStanding.accountId}
                        funded={false}
                        signIn={storageSignIn}
                        onSignedIn={setStorageSignIn}
                        onPaid={() => void readSetupStanding()}
                        log={log}
                      />
                    </>
                  ) : (
                    <p className="error-text">
                      <Icon name="alert" />
                      Your 0G Storage account can’t store files now ({setupStanding.reason ?? 'stopped'}).
                    </p>
                  )}
                </div>
              )}
              <div className="banner-actions">
                <button className="btn primary" disabled={restoreBusy !== null || setupStopped} onClick={() => void createDrive()}>
                  {restoreBusy ?? (masterKeyHex ? 'Finish setup' : 'Create my drive')}
                </button>
                {!masterKeyHex && (
                  <>
                    <input
                      className="key-input"
                      placeholder="or import an existing 0x… key"
                      value={keyImport}
                      onChange={(e) => setKeyImport(e.target.value)}
                    />
                    <button className="btn" onClick={importKey}>Import</button>
                  </>
                )}
              </div>
              {restoreError && <p className="error-text"><Icon name="alert" />{restoreError}</p>}
              {unstableFor === wallet.address && (
                <form
                  className="password-setup"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void createDriveWithPassword()
                  }}
                >
                  <strong>Set up with a recovery password instead.</strong> Your drive key is locked
                  with this password and kept with your drive on 0G: it’s how you open the drive on
                  another device (or with its key file). Nobody can reset it. Setup asks for 1 signature
                  (linking your wallet to your drive).
                  <div className="banner-actions">
                    <input
                      className="key-input"
                      type="password"
                      placeholder={`recovery password (at least ${MIN_PASSWORD} characters)`}
                      value={setupPw1}
                      onChange={(e) => setSetupPw1(e.target.value)}
                      autoComplete="new-password"
                    />
                    <input
                      className="key-input"
                      type="password"
                      placeholder="type it again"
                      value={setupPw2}
                      onChange={(e) => setSetupPw2(e.target.value)}
                      autoComplete="new-password"
                    />
                    <button className="btn primary" type="submit" disabled={restoreBusy !== null || setupStopped || !setupPw1 || !setupPw2}>
                      {restoreBusy ?? 'Create with password'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      )}

      {wallet && !readOnly && masterKeyHex && card && keyFileNudge && (
        <div className="banner key">
          <strong>Your drive is ready.</strong> It opens on another device only with its recovery
          password or its key file: export the key file and keep it somewhere safe.
          <div className="banner-actions">
            <button className="btn primary" onClick={downloadKeyBackup}>Export key file</button>
            <button className="btn" onClick={() => setKeyFileNudge(false)}>Later</button>
          </div>
        </div>
      )}

      {wallet && !readOnly && masterKeyHex && card && standing?.verdict === 'stop' && !stoppedBannerHidden && (
        <div className="banner warn stopped-banner" role="status">
          <Icon name="alert" />
          <div className="stopped-text">
            <strong>{stoppedWords(standing).title}</strong> {stoppedWords(standing).detail}
          </div>
          <div className="banner-actions">
            {stoppedWords(standing).fundable && (
              <button className="btn primary" onClick={() => setFundsOpen(true)}>
                Add funds
              </button>
            )}
            <button className="btn small" onClick={() => setStoppedBannerHidden(true)} aria-label="Hide this notice" title="Hide">
              <Icon name="close" />
            </button>
          </div>
        </div>
      )}

      <main className="main">
        <div className="layout">
        {navOpen && <div className="nav-backdrop" onClick={() => setNavOpen(false)} />}
        <aside className={`sidebar${navOpen ? ' open' : ''}`}>
          {drive ? (
            <>
              <nav className="nav">
                <button
                  className={`nav-item${view === 'drive' && currentPath === '' ? ' active' : ''}`}
                  onClick={() => { setView('drive'); setCurrentPath('') }}
                >
                  <FolderGlyph />
                  <span>My Drive</span>
                </button>
                {buildTree(drive.paths).map((node) => (
                  <TreeRow
                    key={node.path}
                    node={node}
                    depth={1}
                    currentPath={view === 'drive' ? currentPath : ''}
                    expanded={expandedFolders}
                    unfolded={unfoldedChains}
                    onUnfold={unfoldChain}
                    hasFiles={(p) => (drive.folders.get(p)?.files.length ?? 0) > 0}
                    onToggle={toggleFolder}
                    onSelect={(p) => { setView('drive'); setCurrentPath(p) }}
                    onRename={openFolderRename}
                    onMove={(p) => openMove({ kind: 'folder', path: p })}
                    onRemove={removeFolder}
                    disabled={busy !== null || readOnly}
                  />
                ))}
                <button
                  className={`nav-item${view === 'categories' ? ' active' : ''}`}
                  onClick={() => { smart.clearSearch(); setView('categories') }}
                >
                  <Icon name="tag" className="tree-folder-ico" />
                  <span>Tags</span>
                  {suggestions.fresh > 0 && cats?.topics && !readOnly && (
                    <span className="nav-count nav-fresh" title="New suggested tags">{suggestions.fresh} new</span>
                  )}
                </button>
                <button
                  className={`nav-item${view === 'trash' ? ' active' : ''}`}
                  onClick={() => setView('trash')}
                  data-guide="trash"
                >
                  <svg className="tree-folder-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v6M14 11v6" /></svg>
                  <span>Trash</span>
                  {drive.trash?.files.length ? (
                    <span className="nav-count">{drive.trash.files.length}</span>
                  ) : null}
                </button>
              </nav>
              {wallet && masterKeyHex && !readOnly && (
                <SideSection
                  id="storage"
                  title="Storage"
                  summary={
                    standing === undefined ? null : standing?.verdict === 'serve' ? (
                      accountBalance ? (
                        accountBalance.low ? <span className="sec-off">Active · {accountBalance.amount}</span> : <SecOk>Active · {accountBalance.amount}</SecOk>
                      ) : (
                        <SecOk>Active</SecOk>
                      )
                    ) : (
                      <span className="sec-off">{standing ? 'Stopped' : 'Not set up'}</span>
                    )
                  }
                  folded={folded.has('storage')}
                  onToggle={toggleSection}
                >
                  <div className="sec-grid">
                    <SecRow
                      id="storage"
                      hint={
                        standing?.verdict === 'stop'
                          ? `${stoppedWords(standing).title} ${stoppedWords(standing).detail}`
                          : 'Your 0G Storage account keeps your files and pays for the space they take. Add funds by card below, or on the testnet send 0G your account id.'
                      }
                      status={
                        standing === undefined ? (
                          <SecOff>Checking…</SecOff>
                        ) : standing === null ? (
                          <SecOff>Not set up</SecOff>
                        ) : standing.verdict === 'serve' ? (
                          <SecOk>Active</SecOk>
                        ) : (
                          <SecOff>Stopped{standing.reason ? ` · ${standing.reason}` : ''}</SecOff>
                        )
                      }
                      action={
                        standing ? (
                          <button
                            className="sec-action"
                            onClick={() => {
                              void navigator.clipboard.writeText(standing.accountId).then(
                                () => {
                                  setAccountCopied(true)
                                  setTimeout(() => setAccountCopied(false), 1500)
                                },
                                // no clipboard here: show the id to copy by hand
                                () => log(`Your 0G Storage account id: ${standing.accountId}`)
                              )
                            }}
                            aria-label="Copy your 0G Storage account id"
                            title={standing.accountId}
                          >
                            {accountCopied ? 'Copied' : 'Copy account id'}
                          </button>
                        ) : null
                      }
                    />
                    {standing && accountBalance !== undefined && (
                      <SecRow
                        id="balance"
                        label="Balance"
                        hint="What your 0G Storage account has left to pay for your files’ space, as 0G last read it."
                        status={
                          accountBalance === null ? (
                            <SecOff>Reading…</SecOff>
                          ) : (
                            <span className={`sec-balance${accountBalance.low ? ' low' : ''}`}>
                              <strong>{accountBalance.amount}</strong>
                              {accountBalance.detail && <span className="muted"> · {accountBalance.detail}</span>}
                            </span>
                          )
                        }
                      />
                    )}
                    {standing && (
                      <SecRow
                        id="funds"
                        label="Funds"
                        hint="Add funds to your 0G Storage account by card."
                        status={standing.verdict === 'stop' ? <SecOff>Needed</SecOff> : null}
                        action={
                          <button className="sec-action" onClick={() => setFundsOpen(true)}>
                            Add funds
                          </button>
                        }
                      />
                    )}
                  </div>
                </SideSection>
              )}
              {wallet && masterKeyHex && (
                <SideSection
                  id="security"
                  title="Security"
                  summary={readOnly ? null : securityGaps.length ? <span className="sec-off">{securityGaps.join(' · ')}</span> : <SecOk>All set</SecOk>}
                  folded={folded.has('security')}
                  onToggle={toggleSection}
                >
                  <div className="sec-grid">
                    {!readOnly && (
                      <>
                        <SecRow
                          id="recovery"
                          label="Recovery"
                          hint={
                            card && !card.wrappedUnderSignature && card.wrappedUnderPassword
                              ? 'Your drive key, locked to your recovery password and kept with your drive on 0G'
                              : 'Your drive key, locked to a wallet signature and kept with your drive on 0G'
                          }
                          status={
                            // every drive is set up with one or the other (D48)
                            card?.wrappedUnderSignature ? <SecOk>On</SecOk> : <SecOk>Password only</SecOk>
                          }
                        />
                        <SecRow
                          id="password"
                          label="Password"
                          hint="Opens your drive read-only if you lose this wallet, after signing in with your email"
                          status={hasPassword ? <SecOk>Set</SecOk> : <SecOff>{hasPassword === null && hasBackup ? 'Unknown' : 'Not set'}</SecOff>}
                          action={
                            <button
                              className="sec-action"
                              onClick={openPasswordDialog}
                              disabled={restoreBusy !== null}
                              aria-label={hasPassword ? 'Change recovery password' : 'Set recovery password'}
                            >
                              {hasPassword ? 'Change' : 'Set'}
                            </button>
                          }
                        />
                      </>
                    )}
                    <SecRow
                      id="key-file"
                      label="Key file"
                      hint="A copy of your drive key to keep offline"
                      action={
                        <button className="sec-action" onClick={downloadKeyBackup} aria-label="Export key file">
                          Export
                        </button>
                      }
                    />
                  </div>
                  {restoreError && !readOnly && <p className="error-text sec-error"><Icon name="alert" />{restoreError}</p>}
                </SideSection>
              )}
              <SideSection
                id="on-device-ai"
                title="On-device AI"
                summary={
                  !smart.enabled ? (
                    <span className="sec-off">Off</span>
                  ) : smart.model.loading ? (
                    <span className="sec-off">Loading…</span>
                  ) : smart.model.error ? (
                    <span className="sec-off">Names only</span>
                  ) : (
                    <SecOk>On</SecOk>
                  )
                }
                folded={folded.has('on-device-ai')}
                onToggle={toggleSection}
              >
                <label className="sec-item sec-toggle">
                  <input
                    type="checkbox"
                    checked={smart.enabled}
                    onChange={(e) => smart.toggle(e.target.checked)}
                  />
                  <span>Smart search &amp; organize</span>
                </label>
                <div className="sec-item muted">
                  {smart.model.loading
                    ? describeModelStatus(smart.model)
                    : smart.model.error && smart.enabled
                      ? `Models failed to load (${modelErrorReason(smart.model.error)}). Search matches names only; retry from the search box.`
                      : smart.enabled
                      ? 'Runs on this device. Models (~250 MB) download once.'
                      : isPhone()
                      ? 'Off — search matches file names only. Off on phones at first: the models need about 600 MB of memory.'
                      : 'Off — search matches file names only.'}
                </div>
                {smart.enabled && !readOnly && (smart.index.remaining > 0 || smart.index.unsaved > 0 || smart.index.nameOnly > 0) && (
                  <div className="sec-item muted search-index" aria-live="polite">
                    {smart.index.remaining > 0 && (
                      <div>
                        {smart.index.working
                          ? `Indexing ${smart.index.working}… ${smart.index.remaining} to go`
                          : `${smart.index.remaining} file${smart.index.remaining === 1 ? '' : 's'} to index for search`}
                      </div>
                    )}
                    {smart.index.unsaved > 0 && (
                      <div>
                        {smart.index.unsaved} indexed on this device ·{' '}
                        <button
                          className="link"
                          disabled={busy !== null || smart.saving}
                          onClick={() => void smart.saveIndex()}
                          title="Save these files' search entries in your drive, for your other devices. They're also saved with your next change."
                        >
                          Save
                        </button>
                      </div>
                    )}
                    {smart.index.nameOnly > 0 && (
                      <div title="Their content couldn't be read (or has no text), so search matches their names only.">
                        {smart.index.nameOnly} indexed by name only
                      </div>
                    )}
                  </div>
                )}
              </SideSection>
            </>
          ) : (
            <div className="sidebar-empty">
              {wallet ? 'Setting up your drive…' : 'Connect your wallet to begin.'}
            </div>
          )}
        </aside>

        <div className="content">
        {drive && (
          <section className="toolbar">
            <SearchBox
              value={smart.query}
              onChange={smart.setQuery}
              onClear={smart.clearSearch}
              searching={smart.searching}
              model={smart.model}
              onRetry={smart.retryModels}
            />
            <nav className="breadcrumb">
              <button className="crumb" onClick={() => { setView('drive'); setCurrentPath('') }}>
                My drive
              </button>
              {view === 'drive' && crumbsHidden > 0 && (
                <span>
                  <span className="crumb-sep">/</span>
                  <button className="crumb crumb-more" onClick={() => setCrumbsOpen(true)}
                    title={pathSegments.slice(0, crumbsHidden).join(' / ')} aria-label="Show the whole path">
                    …
                  </button>
                </span>
              )}
              {view === 'drive' && pathSegments.map((seg, i) => i >= crumbsHidden && (
                <span key={i}>
                  <span className="crumb-sep">/</span>
                  <button
                    className="crumb"
                    onClick={() => { setView('drive'); setCurrentPath(pathSegments.slice(0, i + 1).join('/')) }}
                  >
                    {seg}
                  </button>
                </span>
              ))}
              {view === 'trash' && <span className="crumb-sep">/ Trash</span>}
              {view === 'categories' && <span className="crumb-sep">/ Tags</span>}
            </nav>
            <div className="toolbar-actions">
              {selectedIds.length > 0 && (
                <div className="sel-bar">
                  <span className="sel-count">{selectedIds.length} selected</span>
                  {view === 'trash' ? (
                    <>
                      <button className="btn small" disabled={busyText !== null} onClick={restoreSelected}>
                        Restore selected
                      </button>
                      <button className="btn small danger" disabled={busyText !== null} onClick={trashSelected}>
                        Delete forever
                      </button>
                    </>
                  ) : readOnly ? (
                    <button className="btn small danger" disabled={busyText !== null} onClick={trashSelected}>
                      Trash selected
                    </button>
                  ) : (
                    <>
                      <button className="btn small" disabled={busyText !== null}
                        onClick={() => openMove({
                          kind: 'files',
                          ids: selectedIds,
                          from: currentPath,
                          label: selectedIds.length === 1
                            ? shownFiles.find((f) => f.id === selectedIds[0])?.name ?? '1 file'
                            : `${selectedIds.length} files`,
                        })}>
                        Move to…
                      </button>
                      <button className="btn small" disabled={busyText !== null} onClick={() => setCategorizeFor(selectedIds)}>
                        <Icon name="tag" />
                        Add tag
                      </button>
                      <button className="btn small danger" disabled={busyText !== null} onClick={trashSelected}>
                        Trash selected
                      </button>
                    </>
                  )}
                  <button className="btn small" onClick={() => setSelectedIds([])}>Clear</button>
                </div>
              )}
              {view === 'drive' && !readOnly && (
                <button className="btn small" disabled={busyText !== null} onClick={newFolder} data-guide="new-folder">
                  <Icon name="folderPlus" />
                  New folder
                </button>
              )}
              {view === 'trash' && (drive?.trash?.files.length ?? 0) > 0 && (
                <button className="btn small danger" disabled={busyText !== null} onClick={() => void emptyTrash()}>
                  Empty trash
                </button>
              )}
              <button
                className="btn small"
                disabled={busy !== null}
                onClick={() => void reloadDrive().then((ok) => ok && showToast({ text: 'Your drive is up to date' }))}
                data-guide="sync"
              >
                <Icon name="sync" />
                Sync
              </button>
              <div className="layout-toggle" role="group" aria-label="Layout">
                <button
                  className={layout === 'list' ? 'active' : ''}
                  onClick={() => chooseLayout('list')}
                  title="List view"
                  aria-pressed={layout === 'list'}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16" /></svg>
                </button>
                <button
                  className={layout === 'grid' ? 'active' : ''}
                  onClick={() => chooseLayout('grid')}
                  title="Grid view"
                  aria-pressed={layout === 'grid'}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z" /></svg>
                </button>
              </div>
            </div>
          </section>
        )}

        {queue.length > 0 && (
          <section className="queue">
            <h2>
              Uploads <span className="count">{queue.filter((q) => q.state !== 'done' && q.state !== 'error').length} active</span>
              {queue.every((q) => q.state === 'done' || q.state === 'error') && (
                <button className="btn small" onClick={() => setQueue([])}>clear</button>
              )}
            </h2>
            {queue.map((q) => (
              <div key={q.id} className={`queue-item q-${q.state}`}>
                <span className="q-name">{q.name}</span>
                <span className="q-size">{fmtSize(q.size)}</span>
                <span className={`q-state s-${q.state}`}>
                  {q.state === 'uploading' && (q.percent !== undefined ? `${q.percent}%` : 'uploading')}
                  {(q.state === 'sealing' || q.state === 'registering') && <Icon name="clock" />}
                  {q.state === 'sealing' && 'sealing'}
                  {q.state === 'registering' && 'saving to your drive'}
                  {q.state === 'done' && <><Icon name="check" />{q.message ?? 'stored'}</>}
                  {q.state === 'error' && <><Icon name="alert" />{q.message ?? 'failed'}</>}
                  {q.state === 'queued' && 'queued'}
                </span>
                {q.state === 'uploading' && q.message && (
                  <span className="q-msg muted">{q.message}</span>
                )}
              </div>
            ))}
          </section>
        )}

        {wallet && !readOnly && (
        <section
          className={`dropzone ${dragOver ? 'over' : ''} ${!wallet || view !== 'drive' || !masterKeyHex ? 'disabled' : ''}`}
          onDragOver={(e) => {
            e.preventDefault()
            setDragOver(true)
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragOver(false)
            if (e.dataTransfer.files.length && view !== 'categories') uploadFiles(e.dataTransfer.files)
          }}
        >
          <label className="upload-label">
            <input
              type="file"
              multiple
              disabled={!wallet || view !== 'drive' || !masterKeyHex}
              onChange={(e) => {
                if (e.target.files?.length) uploadFiles(e.target.files)
                e.target.value = ''
              }}
            />
            <div className="dropzone-inner">
              <div className="dropzone-title">
                {view === 'trash'
                  ? 'Trash view — switch to My drive to upload'
                  : view === 'categories'
                    ? 'Tags view — open a folder to upload'
                    : (
                    <>
                      <span className="dz-pointer">Drop files here or click to upload</span>
                      <span className="dz-touch">Tap to upload files</span>
                      {currentPath !== '' && ` to ${currentPath}`}
                    </>
                  )}
              </div>
              <div className="dropzone-sub">
                Per-file encryption · stored on 0G Storage
              </div>
            </div>
          </label>
        </section>
        )}

        {!wallet && !readOnly ? (
          <Welcome onConnect={connect} busy={reconnecting ? 'reconnecting' : connecting ? 'connecting' : null} error={connectError} />
        ) : smart.results !== null ? (
          <SearchResults
            query={smart.resultsQuery}
            results={smart.results}
            searching={smart.searching}
            renderThumb={(m) => <FileThumb meta={m} load={loadBytes} fallback={<FileIcon meta={m} />} />}
            onOpen={(m) => (canPreview(m) ? setPreviewFor(m) : void download(m))}
            onGoToFolder={(p) => {
              smart.clearSearch()
              setView('drive')
              setCurrentPath(p)
            }}
            actions={(m) => (
              <>
                <button className="btn small" disabled={busy !== null} onClick={() => download(m)} title="Download" aria-label="Download">
                  <ActionLabel icon="download" />
                </button>
                <button
                  className="btn small"
                  disabled={busy !== null || !m.wrappedKey}
                  title={m.wrappedKey ? 'Share this file' : 'Legacy file — re-upload to enable sharing'}
                  onClick={() => openShare(m)}
                  aria-label="Share"
                >
                  <ActionLabel icon="share" />
                </button>
              </>
            )}
            onClear={smart.clearSearch}
          />
        ) : view === 'categories' && cats ? (
          <CategoriesView
            data={cats}
            selected={catSel}
            onSelect={setCatSel}
            hint={
              !smart.enabled
                ? 'Turn on smart search (sidebar → On-device AI) for auto tags, and to tag files by your tags’ names; for now, by type and by hand.'
                : !cats.topics
                  ? 'Topics show once the on-device search model is ready.'
                  : smart.index.remaining > 0
                    ? `${smart.index.remaining} file${smart.index.remaining === 1 ? ' isn’t' : 's aren’t'} indexed yet: they join their topics as they are.`
                    : null
            }
            canEdit={!readOnly}
            onNew={() => void newCategory()}
            suggest={cats.topics ? suggestions : undefined}
            nameProblem={(n) => ownNameProblem(n)}
            onKeep={(name, ids) => createCategory(name, ids, true)}
            onRename={(c) => void renameCategory(c)}
            onDelete={(c) => void deleteCategory(c)}
            onTakeOut={takeOutOfCategory}
            renderThumb={(m) => <FileThumb meta={m} load={loadBytes} fallback={<FileIcon meta={m} />} />}
            onOpen={(m) => (canPreview(m) ? setPreviewFor(m) : void download(m))}
            onGoToFolder={(p) => {
              setView('drive')
              setCurrentPath(p)
            }}
            actions={(m) => (
              <>
                <button className="btn small" disabled={busy !== null} onClick={() => download(m)} title="Download" aria-label="Download">
                  <ActionLabel icon="download" />
                </button>
                <button
                  className="btn small"
                  disabled={busy !== null || !m.wrappedKey}
                  title={m.wrappedKey ? 'Share this file' : 'Legacy file — re-upload to enable sharing'}
                  onClick={() => openShare(m)}
                  aria-label="Share"
                >
                  <ActionLabel icon="share" />
                </button>
              </>
            )}
          />
        ) : (
        <section className="files">
          {view === 'drive' && drive && smart.enabled && shownFiles.length > 0 && !readOnly && (
            <div className="ai-bar">
              <button className="btn small" disabled={busy !== null || smart.suggesting} onClick={smart.findSuggestions}>
                <Icon name="sparkles" />
                {smart.suggesting ? 'Thinking…' : 'Suggest organization'}
              </button>
            </div>
          )}
          {smart.suggestions && view === 'drive' && (
            <SuggestionsPanel
              suggestions={smart.suggestions}
              busy={busy !== null}
              onApply={smart.applySuggestions}
              onDismiss={smart.dismissSuggestions}
            />
          )}
          <div className="files-head">
            <h2 title={view === 'drive' && currentPath !== '' ? currentPath : undefined}>
              {view === 'trash' ? 'Trash' : currentPath === '' ? 'My drive' : baseName(currentPath)}{' '}
              <span className="count">{shownFiles.length}</span>
            </h2>
            {view === 'drive' && shownFiles.length > 0 && (
              <label className="group-toggle">
                <input type="checkbox" checked={groupBy} onChange={(e) => chooseGroupBy(e.target.checked)} />
                Group by tag
              </label>
            )}
          </div>
          {view === 'trash' && (
            <p className="trash-note muted">
              {readOnly
                ? 'Files in trash are still stored, and paid for, until you delete them forever.'
                : `Files in trash are deleted forever after ${TRASH_DAYS} days.`}
            </p>
          )}
          {folderBlock}
          {shownFiles.length === 0 && shownFolders.length > 0 ? null : shownFiles.length === 0 && view === 'drive' && drive ? (
            <div className="hero">
              <HeroIcon />
              <h3>Your drive lives on 0G Storage</h3>
              <p className="hero-sub">
                Encrypted per file · paid from your storage balance · restorable on any device with one signature
              </p>
              <p className="hero-hint">Use the upload zone above to store your first file</p>
            </div>
          ) : shownFiles.length === 0 ? (
            <p className="empty">
              {view === 'trash' ? 'Trash is empty.' : ''}
            </p>
          ) : layout === 'grid' ? (
            <>
            <label className="grid-select-all">
              <SelectAllBox total={shownFiles.length} selected={selectedIds.length} onChange={toggleAll} />
              <span>Select all</span>
            </label>
            <div className={sections ? 'grid-sections' : 'grid'}>
              {sections
                ? sections.map((sec) => (
                    <section key={sec.id} className="group-sec" aria-label={sec.name}>
                      <h3 className="group-title">{sec.name} <span className="count">{sec.items.length}</span></h3>
                      <div className="grid">{sec.items.map(renderTile)}</div>
                    </section>
                  ))
                : shownFiles.map(renderTile)}
            </div>
            </>
          ) : (
            <table>
              <thead>
                <tr>
                  <th className="th-check">
                    <SelectAllBox total={shownFiles.length} selected={selectedIds.length} onChange={toggleAll} />
                  </th>
                  <th>Name</th>
                  <th className="col-wide">Size</th>
                  <th className="col-wide">Uploaded</th>
                  <th className="col-wide">Root</th>
                  <th></th>
                </tr>
              </thead>
              {sections ? (
                sections.map((sec) => (
                  <tbody key={sec.id} className="group-body">
                    <tr className="group-row">
                      <th colSpan={6} scope="rowgroup">
                        {sec.name} <span className="count">{sec.items.length}</span>
                      </th>
                    </tr>
                    {sec.items.map(renderRow)}
                  </tbody>
                ))
              ) : (
                <tbody>{shownFiles.map(renderRow)}</tbody>
              )}
            </table>
          )}
        </section>
        )}

        <section className="activity">
          <h2>Activity</h2>
          {activities.length === 0 ? (
            <p className="empty">Nothing yet.</p>
          ) : (
            <ul>
              {activities.map((a) => (
                <li key={a.id}>
                  <span className="ts">{new Date(a.ts).toLocaleTimeString()}</span>{' '}
                  {a.msg}
                  {a.percent !== undefined && <span className="pct"> {a.percent}%</span>}
                </li>
              ))}
            </ul>
          )}
        </section>
        </div>
        </div>
      </main>

      {categorizeFor && (
        <CategorizeDialog
          count={categorizeFor.length}
          own={drive?.categories?.own ?? []}
          onPick={(id, name) => {
            putInCategory(categorizeFor, id, name)
            setCategorizeFor(null)
            setSelectedIds([])
          }}
          onNew={(name) => {
            createCategory(name, categorizeFor)
            setCategorizeFor(null)
            setSelectedIds([])
          }}
          onClose={() => setCategorizeFor(null)}
        />
      )}

      {fundsOpen && standing && masterKeyHex && (
        <div className="modal-backdrop" {...closeOnBackdrop(() => setFundsOpen(false))}>
          <div
            className="modal funds-modal"
            role="dialog"
            aria-label="Add funds"
            tabIndex={-1}
            ref={focusOnMount}
            onClick={(e) => e.stopPropagation()}
          >
            <h2>Add funds</h2>
            <p className="muted">
              {standing.verdict === 'serve'
                ? 'Your 0G Storage account is active. Funds you add keep it paying for your files’ space.'
                : `Your 0G Storage account can’t store files now (${standing.reason ?? 'stopped'}).`}
            </p>
            <AccountFunds
              accountId={standing.accountId}
              funded={standing.verdict === 'serve'}
              signIn={storageSignIn}
              onSignedIn={setStorageSignIn}
              onPaid={() => {
                refreshStanding(hexToBytes(masterKeyHex))
                setBalanceTick((t) => t + 1)
              }}
              log={log}
            />
            <div className="modal-actions">
              <button className="btn" type="button" onClick={() => setFundsOpen(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {previewFor && (
        <PreviewModal
          meta={previewFor}
          load={loadBytes}
          onDownload={(data) => {
            const meta = previewFor
            void saveBytes(data, meta.name, meta.mime).then((result) => saved(result, data, meta))
          }}
          onClose={() => setPreviewFor(null)}
        />
      )}

      {pwDialog && (
        <div className="modal-backdrop" {...closeOnBackdrop(() => restoreBusy === null && setPwDialog(false))}>
          <form
            className="modal"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault()
              void submitPassword()
            }}
          >
            <h2>{hasPassword ? 'Change recovery password' : 'Set a recovery password'}</h2>
            <p className="muted">
              Opens your drive (read-only) if you lose this wallet: on the start screen, choose
              “Open your drive with its recovery password” and enter your wallet address and this
              password.
            </p>
            <p className="muted">
              The locked backup is public, so anyone can try to guess the password: use a long one —
              several unrelated words. Nobody can reset it for you.
              {hasPassword && ' The new password replaces the current one, which stops working.'}
              {card && !card.wrappedUnderSignature && ' This drive has no wallet-signature recovery: the password (or the key file) is the only way to open it on another device.'}
            </p>
            <input
              className="key-input wide"
              type="password"
              placeholder={`new password (at least ${MIN_PASSWORD} characters)`}
              value={pw1}
              onChange={(e) => setPw1(e.target.value)}
              autoComplete="new-password"
              autoFocus
            />
            <input
              className="key-input wide"
              type="password"
              placeholder="type it again"
              value={pw2}
              onChange={(e) => setPw2(e.target.value)}
              autoComplete="new-password"
            />
            {pwError && <p className="error-text"><Icon name="alert" />{pwError}</p>}
            <div className="modal-actions">
              <button className="btn" type="button" onClick={() => setPwDialog(false)} disabled={restoreBusy !== null}>
                Cancel
              </button>
              <button className="btn primary" type="submit" disabled={restoreBusy !== null || !pw1 || !pw2}>
                {restoreBusy ?? (hasPassword ? 'Change password' : 'Set password')}
              </button>
            </div>
            <p className="muted small-print">Saved with your drive on 0G</p>
          </form>
        </div>
      )}

      {dupAsk &&
        (() => {
          const { items, taken, resolve } = dupAsk
          const anyReplaceable = items.some((it) => it.replaceable)
          // the typed names: checked like Rename, against the folder and each other
          const problems = dupNames.map((raw, j) => {
            const name = raw.trim()
            const k = name.toLowerCase()
            return (
              fileNameProblem(name) ??
              (taken.has(k) ? `“${name}” is already used here.` : null) ??
              (dupNames.some((o, x) => x !== j && o.trim().toLowerCase() === k) ? 'Two files can’t get the same name.' : null)
            )
          })
          const keepOk = problems.every((p) => p === null)
          // Replace uses the typed names only for files with nothing to replace
          const replaceOk = problems.every((p, j) => p === null || items[j].replaceable)
          const names = () => dupNames.map((n) => n.trim())
          return (
            <div className="modal-backdrop" {...closeOnBackdrop(() => resolve({ kind: 'cancel' }))}>
              <form
                className="modal dup-modal"
                role="dialog"
                aria-label="Files with the same name"
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.key === 'Escape' && resolve({ kind: 'cancel' })}
                onSubmit={(e) => {
                  e.preventDefault()
                  if (keepOk) resolve({ kind: 'keep', names: names() })
                }}
              >
                <h2>
                  {items.length === 1 ? `“${items[0].name}” is already here` : `${items.length} names are already here`}
                </h2>
                <p className="muted">
                  Upload them under new names (edit them below){anyReplaceable ? ', replace the files already here' : ''}, or
                  skip them.
                </p>
                <ul className="dup-list">
                  {items.map((it, j) => (
                    <li key={j}>
                      <label className="dup-from" htmlFor={`dup-name-${j}`}>
                        {it.name}
                        {it.replaceable ? '' : ' · already uploading or in this drop'}
                      </label>
                      <input
                        id={`dup-name-${j}`}
                        className="key-input wide"
                        aria-label={`New name for ${it.name}`}
                        value={dupNames[j] ?? ''}
                        maxLength={300}
                        onChange={(e) => setDupNames((ns) => ns.map((n, x) => (x === j ? e.target.value : n)))}
                        onFocus={(e) => {
                          // select the name without its extension, like Rename
                          const dot = e.target.value.lastIndexOf('.')
                          e.target.setSelectionRange(0, dot > 0 ? dot : e.target.value.length)
                        }}
                        autoFocus={j === 0}
                        spellCheck={false}
                        autoComplete="off"
                      />
                      {problems[j] && <p className="error-text"><Icon name="alert" />{problems[j]}</p>}
                    </li>
                  ))}
                </ul>
                {anyReplaceable && (
                  <p className="muted small-print">
                    Replace moves the file{items.filter((it) => it.replaceable).length === 1 ? '' : 's'} already here to trash (you
                    can restore {items.filter((it) => it.replaceable).length === 1 ? 'it' : 'them'}), in the same change.
                  </p>
                )}
                <div className="modal-actions">
                  <button className="btn" type="button" onClick={() => resolve({ kind: 'cancel' })}>
                    Cancel
                  </button>
                  <button className="btn" type="button" onClick={() => resolve({ kind: 'skip' })}>
                    Skip
                  </button>
                  {anyReplaceable && (
                    <button
                      className="btn"
                      type="button"
                      disabled={!replaceOk}
                      onClick={() => resolve({ kind: 'replace', names: names() })}
                    >
                      Replace
                    </button>
                  )}
                  <button className="btn primary" type="submit" disabled={!keepOk}>
                    Upload with these names
                  </button>
                </div>
              </form>
            </div>
          )
        })()}

      {renameFor && (() => {
        const isFile = renameFor.kind === 'file'
        const oldName = isFile ? renameFor.meta.name : baseName(renameFor.path)
        const name = renameTo.trim()
        const ext = (n: string) => (/\.([^./]+)$/.exec(n)?.[1] ?? '').toLowerCase()
        const same = (n: string) => n.toLowerCase() === name.toLowerCase()
        let problem: string | null
        if (isFile) {
          const clash = !same(oldName) && shownFiles.some((f) => f.id !== renameFor.meta.id && same(f.name))
          problem = fileNameProblem(name) ?? (clash ? `There is already a file named “${name}” in this folder.` : null)
        } else {
          const parent = renameFor.path.includes('/') ? renameFor.path.slice(0, renameFor.path.lastIndexOf('/')) : ''
          const clash = drive && !same(oldName)
            ? subFolders(drive, parent).map(baseName).find((n) => same(n))
            : undefined
          problem = folderNameProblem(name) ?? (clash ? `There is already a folder named “${clash}” here.` : null)
        }
        const extChanged = isFile && !problem && ext(name) !== ext(oldName)
        return (
          <div className="modal-backdrop" {...closeOnBackdrop(() => !dialogBusy && setRenameFor(null))}>
            <form
              className="modal rename-modal"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.key === 'Escape' && !dialogBusy && setRenameFor(null)}
              onSubmit={(e) => {
                e.preventDefault()
                if (!problem) void submitRename()
              }}
            >
              <h2>{isFile ? 'Rename file' : 'Rename folder'}</h2>
              <input
                className="key-input wide"
                aria-label="New name"
                value={renameTo}
                maxLength={300}
                onChange={(e) => setRenameTo(e.target.value)}
                onFocus={(e) => {
                  // select the name without its extension, like a desktop file manager
                  const dot = isFile ? oldName.lastIndexOf('.') : -1
                  e.target.setSelectionRange(0, dot > 0 ? dot : oldName.length)
                }}
                autoFocus
                spellCheck={false}
                autoComplete="off"
              />
              {problem && name !== oldName && <p className="error-text"><Icon name="alert" />{problem}</p>}
              {extChanged && (
                <p className="muted">
                  {ext(name)
                    ? `The extension changes from “.${ext(oldName) || '(none)'}” to “.${ext(name)}”. `
                    : 'The name has no extension. '}
                  0GDrive keeps opening it as the type it was uploaded as; other apps may treat it differently after download.
                </p>
              )}
              {renameError && <p className="error-text"><Icon name="alert" />{renameError}</p>}
              <div className="modal-actions">
                <button className="btn" type="button" onClick={() => setRenameFor(null)} disabled={dialogBusy}>
                  Cancel
                </button>
                <button className="btn primary" type="submit" disabled={dialogBusy || !!problem || name === oldName}>
                  {dialogBusy ? 'Renaming…' : 'Rename'}
                </button>
              </div>
              <p className="muted small-print">
                {isFile
                  ? 'The file itself isn’t re-uploaded · links you already shared keep the old name'
                  : 'Nothing inside is re-uploaded · subfolders and files keep their place'}
              </p>
            </form>
          </div>
        )
      })()}

      {moveFor && drive && (() => {
        const close = () => !dialogBusy && setMoveFor(null)
        const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
        const all = [...drive.paths, ...movePending]
        const children = (p: string) => all.filter((x) => parentOf(x) === p).map(baseName)
        const here = moveFor.kind === 'folder' ? parentOf(moveFor.path) : moveFor.from
        const blocked = (p: string) =>
          moveFor.kind === 'folder' && (p === moveFor.path || p.startsWith(moveFor.path + '/'))
        const moving = moveFor.kind === 'files'
          ? shownFiles.filter((f) => moveFor.ids.includes(f.id)).map((f) => f.name)
          : []
        let problem: string | null = null
        if (moveDest !== null) {
          const where = moveDest === '' ? 'My drive' : `“${moveDest}”`
          if (moveFor.kind === 'folder') {
            const clash = children(moveDest).find((n) => same(n, baseName(moveFor.path)))
            if (clash) problem = `There is already a folder named “${clash}” in ${where}.`
          } else {
            const names = (drive.folders.get(moveDest)?.files ?? []).map((f) => f.name)
            const clash = moving.find((m) => names.some((n) => same(n, m)))
            if (clash) problem = `There is already a file named “${clash}” in ${where}.`
          }
        }
        const newName = moveNewName?.trim() ?? ''
        const parentForNew = moveDest ?? here
        const newProblem = moveNewName === null || newName === ''
          ? null
          : folderNameProblem(newName) ??
            (children(parentForNew).some((n) => same(n, newName)) ? `There is already a folder named “${newName}” there.` : null)
        const addNew = () => {
          if (newName === '' || newProblem) return
          const p = parentForNew === '' ? newName : `${parentForNew}/${newName}`
          setMovePending((prev) => [...prev, p])
          setMoveDest(p)
          setMoveNewName(null)
        }
        const options = ['', ...treeOrder(all)]
        return (
          <div className="modal-backdrop" {...closeOnBackdrop(close)}>
            <form
              className="modal move-modal"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.key === 'Escape' && moveNewName === null && close()}
              onSubmit={(e) => {
                e.preventDefault()
                if (moveDest !== null && !problem) void submitMove()
              }}
            >
              <h2>Move “{moveFor.kind === 'folder' ? baseName(moveFor.path) : moveFor.label}”</h2>
              <p className="muted">Choose where it goes.</p>
              <div className="move-list" role="listbox" aria-label="Destination folder">
                {options.map((p) => {
                  const isHere = p === here
                  const disabled = isHere || blocked(p)
                  const depth = p === '' ? 0 : p.split('/').length
                  return (
                    <button
                      key={p || '(root)'}
                      type="button"
                      role="option"
                      aria-selected={moveDest === p}
                      className={`move-opt${moveDest === p ? ' selected' : ''}`}
                      style={{ paddingLeft: 12 + depth * 16 }}
                      disabled={disabled || dialogBusy}
                      onClick={() => setMoveDest(p)}
                    >
                      <FolderGlyph />
                      <span className="move-name">{p === '' ? 'My drive' : baseName(p)}</span>
                      {isHere && <span className="muted move-note">current</span>}
                      {movePending.includes(p) && <span className="muted move-note">new</span>}
                    </button>
                  )
                })}
              </div>
              {moveNewName === null ? (
                <button type="button" className="btn small move-new" disabled={dialogBusy}
                  onClick={() => setMoveNewName('')}>
                  + New folder in {parentForNew === '' ? 'My drive' : `“${baseName(parentForNew)}”`}
                </button>
              ) : (
                <div className="move-new-row">
                  <input
                    className="key-input"
                    aria-label="New folder name"
                    placeholder="Folder name"
                    value={moveNewName}
                    maxLength={300}
                    autoFocus
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(e) => setMoveNewName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') { e.preventDefault(); addNew() }
                      if (e.key === 'Escape') { e.stopPropagation(); setMoveNewName(null) }
                    }}
                  />
                  <button type="button" className="btn small" disabled={newName === '' || !!newProblem} onClick={addNew}>
                    Add
                  </button>
                </div>
              )}
              {newProblem && <p className="error-text"><Icon name="alert" />{newProblem}</p>}
              {problem && <p className="error-text"><Icon name="alert" />{problem}</p>}
              {moveError && <p className="error-text"><Icon name="alert" />{moveError}</p>}
              <div className="modal-actions">
                <button className="btn" type="button" onClick={() => setMoveFor(null)} disabled={dialogBusy}>
                  Cancel
                </button>
                <button className="btn primary" type="submit" disabled={dialogBusy || moveDest === null || !!problem}>
                  {dialogBusy ? 'Moving…' : 'Move here'}
                </button>
              </div>
              <p className="muted small-print">Nothing is re-uploaded{movePending.length > 0 ? ' · new folders are created in the same change' : ''}</p>
            </form>
          </div>
        )
      })()}

      {shareFor && (
        <div className="modal-backdrop" {...closeOnBackdrop(() => setShareFor(null))}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Share “{shareFor.name}”</h2>
            <p className="muted">
              Anyone with the link can download and decrypt this one file until the link ends. The key rides in the URL fragment and never touches a server.
              Your 0G Storage account pays for each download.
            </p>
            <label className="share-days">
              <span>Link works for</span>
              <select
                value={shareDays}
                onChange={(e) => {
                  setShareDays(Number(e.target.value))
                  setShareLink(null)
                }}
              >
                {SHARE_DAYS.map((d) => (
                  <option key={d} value={d}>
                    {d === 1 ? '1 day' : `${d} days`}
                  </option>
                ))}
              </select>
            </label>
            {shareError && <p className="error-text"><Icon name="alert" />{shareError}</p>}
            {shareLink && (
              <div className="share-link-box">
                <input className="key-input wide" readOnly value={shareLink} onFocus={(e) => e.currentTarget.select()} />
                <button
                  className="btn primary small"
                  onClick={() => {
                    void navigator.clipboard.writeText(shareLink)
                    log('Share link copied to clipboard.')
                  }}
                >
                  Copy
                </button>
              </div>
            )}
            <div className="modal-actions">
              <button className="btn" onClick={() => setShareFor(null)}>Close</button>
              <button className="btn primary" disabled={shareBusy !== null} onClick={doShare}>
                {shareBusy ?? 'Create link'}
              </button>
            </div>
          </div>
        </div>
      )}

      {!assistOpen && (
        <button className="assist-fab" onClick={() => setAssistOpen(true)} aria-label="Ask the assistant" title="Ask about 0GDrive">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-6l-4 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" />
            <path d="M9.5 9.2a2.5 2.5 0 1 1 3.3 2.4c-.5.2-.8.6-.8 1.1v.3M12 15.2v.1" />
          </svg>
          <span>Ask</span>
        </button>
      )}
      <AssistantPanel open={assistOpen} onClose={() => setAssistOpen(false)} getStatus={assistantStatus} show={showForAssistant} />
      <footer className="footer">
        0GDrive · {NETWORK.chainName} ({NETWORK.chainId}) ·{' '}
        <a href={NETWORK.faucetUrl} target="_blank" rel="noreferrer">
          Get testnet 0G
        </a>
      </footer>
    </div>
  )
}
