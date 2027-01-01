import { TRASH_DAYS, type DriveState, type FileMeta } from '@0gdrive/core'
import { formatBytes, formatDate, formatDateTime, formatTime, t, tp } from './i18n'

export const DAY_MS = 24 * 60 * 60 * 1000

export function fmtSize(bytes: number): string {
  return formatBytes(bytes)
}

export function fmtDay(ts: number): string {
  return formatDate(ts)
}

export function fmtTime(ts: number): string {
  return formatTime(ts)
}

export function fmtDateTime(ts: number): string {
  return formatDateTime(ts)
}

export function shortHash(hash: string): string {
  return hash.length > 14 ? `${hash.slice(0, 8)}…${hash.slice(-6)}` : hash
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

export function parentOf(path: string): string {
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
}

export interface TreeNode {
  name: string
  path: string
  children: TreeNode[]
}

export function buildTree(folders: string[]): TreeNode[] {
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

export function treeOrder(paths: string[]): string[] {
  const out: string[] = []
  const walk = (nodes: TreeNode[]) =>
    nodes.forEach((n) => {
      out.push(n.path)
      walk(n.children)
    })
  walk(buildTree(paths))
  return out
}

export function subFolders(drive: DriveState, path: string): string[] {
  const prefix = path === '' ? '' : path + '/'
  return drive.paths
    .filter((f) => f.startsWith(prefix) && f.slice(prefix.length).indexOf('/') === -1)
    .sort()
}

export function followFolder(path: string, before: DriveState | null, next: DriveState): string {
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

export function trashDaysLeft(f: FileMeta): number | null {
  return typeof f.trashedAt === 'number'
    ? Math.max(0, Math.ceil((f.trashedAt + TRASH_DAYS * DAY_MS - Date.now()) / DAY_MS))
    : null
}

export function trashLeftShort(f: FileMeta): string {
  const left = trashDaysLeft(f)
  if (left === null) return ''
  return left <= 1 ? t('format.trashWithinDay') : tp('format.trashDaysLeft', left)
}

export function trashGoesColumn(f: FileMeta): string {
  const left = trashDaysLeft(f)
  if (left === null) return ''
  return left <= 1 ? t('format.trashWithinDay') : tp('format.trashInDays', left)
}

export function trashFromLabel(f: FileMeta): string {
  return f.originalPath ? t('format.fromFolder', { path: f.originalPath }) : ''
}

export function mimeLabel(mime: string, name: string): string {
  const ext = name.split('.').pop()?.toUpperCase() ?? ''
  if (mime === 'application/pdf' || ext === 'PDF') return t('format.mime.pdf')
  if (mime === 'image/jpeg' || ext === 'JPG' || ext === 'JPEG') return t('format.mime.jpeg')
  if (mime === 'image/png' || ext === 'PNG') return t('format.mime.png')
  if (mime === 'image/webp' || ext === 'WEBP') return t('format.mime.webp')
  if (mime === 'image/svg+xml' || ext === 'SVG') return t('format.mime.svg')
  if (mime === 'text/markdown' || ext === 'MD') return t('format.mime.markdown')
  if (mime === 'text/plain' || ext === 'TXT') return t('format.mime.text')
  if (mime === 'text/html' || ext === 'HTML') return t('format.mime.html')
  if (mime === 'application/json' || ext === 'JSON') return t('format.mime.json')
  if (mime === 'application/zip' || ext === 'ZIP') return t('format.mime.zip')
  if (ext && ext.length <= 6 && ext !== name.toUpperCase()) return ext
  return mime || t('format.mime.file')
}
