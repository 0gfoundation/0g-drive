// The assistant's only channel to the drive page that embeds it: postMessage,
// with a fixed message list. The drive answers with on/off facts about its
// state (never addresses, file names or keys) and can highlight a control.
// Its counterpart is web/src/Assistant.tsx.

export interface DriveStatus {
  screen: 'start' | 'drive'
  walletConnected: boolean
  network: string
  /** a drive key is loaded in this browser */
  driveOpen: boolean
  readOnly: boolean
  recovery: 'on' | 'off' | 'checking' | 'unknown'
  password: 'set' | 'not-set' | 'unknown'
  onDeviceAi: 'off' | 'ready' | 'loading' | 'error'
  view: 'drive' | 'trash'
  uploading: boolean
  lowBalance: boolean
}

export const SHOW_TARGETS = [
  'connect',
  'lost-wallet',
  'storage',
  'security',
  'recovery',
  'password',
  'key-file',
  'upload',
  'new-folder',
  'trash',
  'search',
  'on-device-ai',
  'share',
  'sync',
  'layout',
] as const
export type ShowTarget = (typeof SHOW_TARGETS)[number]

/** drive origins allowed to embed and talk to the assistant; an entry may
 *  use * for one hostname part, for Vercel preview URLs like
 *  https://0g-drive-*-team.vercel.app */
export function allowedParents(): string[] {
  const env = import.meta.env.VITE_DRIVE_ORIGINS as string | undefined
  if (env) return env.split(',').map((s) => s.trim()).filter(Boolean)
  return ['http://localhost:5173']
}

function allowed(origin: string): boolean {
  return allowedParents().some((pattern) => {
    if (!pattern.includes('*')) return pattern === origin
    const re = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[a-z0-9-]+')
    return new RegExp(`^${re}$`).test(origin)
  })
}

const requested = new URLSearchParams(location.search).get('parent')

function resolveParentOrigin(): string | null {
  if (window.parent === window) return null
  const ancestors = location.ancestorOrigins
  if (ancestors && ancestors.length > 0) {
    for (let i = 0; i < ancestors.length; i++) {
      if (!allowed(ancestors[i])) return null
    }
    const immediate = ancestors[0]
    if (requested && requested !== immediate) return null
    return immediate
  }
  return requested && allowed(requested) ? requested : null
}

/** the drive's origin, if we are embedded by an allowed one */
export const parentOrigin: string | null = resolveParentOrigin()

type ReplyKind = 'status' | 'show'

const SCREENS = new Set(['start', 'drive'])
const RECOVERY_STATES = new Set(['on', 'off', 'checking', 'unknown'])
const PASSWORD_STATES = new Set(['set', 'not-set', 'unknown'])
const AI_STATES = new Set(['off', 'ready', 'loading', 'error'])
const VIEWS = new Set(['drive', 'trash'])

function validateDriveStatus(raw: unknown): DriveStatus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const s = raw as Record<string, unknown>
  if (
    typeof s.screen !== 'string' ||
    !SCREENS.has(s.screen) ||
    typeof s.walletConnected !== 'boolean' ||
    typeof s.network !== 'string' ||
    s.network.length > 120 ||
    typeof s.driveOpen !== 'boolean' ||
    typeof s.readOnly !== 'boolean' ||
    typeof s.recovery !== 'string' ||
    !RECOVERY_STATES.has(s.recovery) ||
    typeof s.password !== 'string' ||
    !PASSWORD_STATES.has(s.password) ||
    typeof s.onDeviceAi !== 'string' ||
    !AI_STATES.has(s.onDeviceAi) ||
    typeof s.view !== 'string' ||
    !VIEWS.has(s.view) ||
    typeof s.uploading !== 'boolean' ||
    typeof s.lowBalance !== 'boolean'
  ) {
    return null
  }
  return {
    screen: s.screen as DriveStatus['screen'],
    walletConnected: s.walletConnected,
    network: s.network,
    driveOpen: s.driveOpen,
    readOnly: s.readOnly,
    recovery: s.recovery as DriveStatus['recovery'],
    password: s.password as DriveStatus['password'],
    onDeviceAi: s.onDeviceAi as DriveStatus['onDeviceAi'],
    view: s.view as DriveStatus['view'],
    uploading: s.uploading,
    lowBalance: s.lowBalance,
  }
}

function validateShowReply(raw: unknown): { shown: boolean; reason?: string } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.shown !== 'boolean') return null
  if (r.reason !== undefined && typeof r.reason !== 'string') return null
  return {
    shown: r.shown,
    ...(typeof r.reason === 'string' ? { reason: r.reason.slice(0, 200) } : {}),
  }
}

let seq = 0
const pending = new Map<number, { kind: ReplyKind; resolve: (v: unknown) => void }>()

window.addEventListener('message', (e) => {
  if (!parentOrigin || e.source !== window.parent || e.origin !== parentOrigin) return
  const m = e.data as { type?: string; id?: number; result?: unknown }
  if (m?.type === '0ga:reply' && typeof m.id === 'number') {
    const entry = pending.get(m.id)
    if (entry) {
      pending.delete(m.id)
      const validated = entry.kind === 'status' ? validateDriveStatus(m.result) : validateShowReply(m.result)
      entry.resolve(validated)
    }
  }
})

function ask<T>(kind: ReplyKind, type: string, payload: object = {}, signal?: AbortSignal): Promise<T | null> {
  const origin = parentOrigin
  if (!origin) return Promise.resolve(null)
  if (signal?.aborted) return Promise.reject(new DOMException('Stopped', 'AbortError'))
  const id = ++seq
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (pending.delete(id)) {
        clearTimeout(timer)
        reject(new DOMException('Stopped', 'AbortError'))
      }
    }
    const done = (v: unknown) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(v as T | null)
    }
    const timer = setTimeout(() => {
      if (pending.delete(id)) {
        signal?.removeEventListener('abort', onAbort)
        resolve(null)
      }
    }, 3000)
    pending.set(id, { kind, resolve: done })
    signal?.addEventListener('abort', onAbort, { once: true })
    window.parent.postMessage({ type, id, ...payload }, origin)
  })
}

export const getDriveStatus = (signal?: AbortSignal) => ask<DriveStatus>('status', '0ga:status', {}, signal)
export const showInDrive = (target: ShowTarget, signal?: AbortSignal) =>
  ask<{ shown: boolean; reason?: string }>('show', '0ga:show', { target }, signal)
export const closePanel = () => {
  if (parentOrigin) window.parent.postMessage({ type: '0ga:close' }, parentOrigin)
}
