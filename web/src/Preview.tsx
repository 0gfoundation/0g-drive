import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { FileMeta } from '@0gdrive/core'
import { getSavedThumb, saveThumb, thumbKey } from './thumbStore'
import { PdfPages, drawsPdfPages } from './PdfPages'
import { HtmlPreview } from './HtmlPreview'
import { MarkdownPreview } from './MarkdownPreview'
import { loadPdfjs } from './pdfjs'
import { closeOnBackdrop } from './backdrop'
import { Icon } from './icons'

import { t } from './i18n'
// ─── Thumbnails ───────────────────────────────────────────────────────
//
// Thumbnails live inside the (encrypted) folder manifest, so they must stay
// small: every manifest version re-uploads all of them. ~96px WebP/JPEG at
// moderate quality is typically 2–6 KB.

const THUMB_MAX_DIM = 96
const THUMB_MAX_LEN = 9000 // characters of data URL
const THUMB_MAX_IMAGE_BYTES = 40 * 1024 * 1024

function canvasToDataUrl(canvas: HTMLCanvasElement): string | undefined {
  for (const q of [0.62, 0.45, 0.3]) {
    let url = canvas.toDataURL('image/webp', q)
    // Safari can't encode WebP and silently returns PNG — use JPEG there
    if (!url.startsWith('data:image/webp')) url = canvas.toDataURL('image/jpeg', q)
    if (url.length <= THUMB_MAX_LEN) return url
  }
  return undefined
}

function drawScaled(
  source: CanvasImageSource,
  w: number,
  h: number
): string | undefined {
  if (!w || !h) return undefined
  const scale = Math.min(1, THUMB_MAX_DIM / Math.max(w, h))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(w * scale))
  canvas.height = Math.max(1, Math.round(h * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) return undefined
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  return canvasToDataUrl(canvas)
}

interface Decoded {
  source: CanvasImageSource
  width: number
  height: number
  close(): void
}

const SVG_MIME = 'image/svg+xml'
const SVG_DEFAULT_DIM = 512 // drawn size when an SVG states no size at all

/**
 * An SVG's drawing size: its width/height, else its viewBox, else a square.
 * Browsers report 0 (or a 300×150 default) for SVGs without width/height.
 */
async function svgSize(blob: Blob, img: HTMLImageElement): Promise<[number, number]> {
  const head = (await blob.slice(0, 4096).text()).match(/<svg\b[^>]*>/i)?.[0] ?? ''
  const attr = (name: string) => head.match(new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, 'i'))?.[1]
  const box = attr('viewBox')?.trim().split(/[\s,]+/).map(Number)
  const vb = box?.length === 4 && box[2] > 0 && box[3] > 0 ? [box[2], box[3]] : null
  if (attr('width') && attr('height') && img.naturalWidth > 0 && img.naturalHeight > 0) {
    return [img.naturalWidth, img.naturalHeight]
  }
  if (vb) {
    const scale = SVG_DEFAULT_DIM / Math.max(vb[0], vb[1])
    return [vb[0] * scale, vb[1] * scale]
  }
  return [SVG_DEFAULT_DIM, SVG_DEFAULT_DIM]
}

/**
 * Decode an image for drawing onto a canvas. SVGs go through an <img>:
 * as an image, an SVG runs no script and loads nothing outside itself,
 * and only its rasterized pixels leave this function.
 */
async function decodeImage(blob: Blob, mime: string): Promise<Decoded> {
  if (mime !== SVG_MIME) {
    const bmp = await createImageBitmap(blob)
    return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() }
  }
  const url = URL.createObjectURL(new Blob([blob], { type: SVG_MIME }))
  const img = new Image()
  try {
    img.src = url
    await withTimeout(img.decode(), 8000)
    const [width, height] = await svgSize(blob, img)
    return { source: img, width, height, close: () => URL.revokeObjectURL(url) }
  } catch (err) {
    URL.revokeObjectURL(url)
    throw err
  }
}

async function imageThumb(blob: Blob, mime: string): Promise<string | undefined> {
  if (blob.size > THUMB_MAX_IMAGE_BYTES) return undefined
  const img = await decodeImage(blob, mime)
  // an SVG stating a small size (an icon) is still drawn at full thumbnail size
  const f = mime === SVG_MIME ? THUMB_MAX_DIM / Math.max(img.width, img.height) : 1
  try {
    return drawScaled(img.source, img.width * f, img.height * f)
  } finally {
    img.close()
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ])
}

async function videoThumb(blob: Blob): Promise<string | undefined> {
  const url = URL.createObjectURL(blob)
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.preload = 'metadata'
  try {
    video.src = url
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        video.onloadeddata = () => resolve()
        video.onerror = () => reject(new Error('video decode failed'))
      }),
      8000
    )
    const t = Number.isFinite(video.duration) ? Math.min(1, video.duration / 10) : 0
    if (t > 0) {
      video.currentTime = t
      await withTimeout(
        new Promise<void>((resolve) => {
          video.onseeked = () => resolve()
        }),
        8000
      )
    }
    return drawScaled(video, video.videoWidth, video.videoHeight)
  } finally {
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(url)
  }
}

// A PDF's thumbnail is its first page, drawn with pdf.js onto white (pages
// with no background would otherwise turn black). PDF scripting is off in
// pdf.js's display API; only the canvas pixels are kept.
const PDF_RENDER_TIMEOUT_MS = 15_000

function isPdfFile(mime: string, name: string): boolean {
  return mime === 'application/pdf' || name.split('.').pop()?.toLowerCase() === 'pdf'
}

const MAX_PAGE_PIXELS = 1_000_000

/**
 * Page 1 of a PDF on a canvas, scaled so its longer side is `side` (with
 * `fill`, its shorter side), and never past MAX_PAGE_PIXELS.
 */
async function drawPdfPage(blob: Blob, side: number, fill: boolean): Promise<HTMLCanvasElement> {
  const data = new Uint8Array(await blob.arrayBuffer())
  if (new TextDecoder().decode(data.subarray(0, 5)) !== '%PDF-') throw new Error('not a PDF')
  const pdfjs = await loadPdfjs()
  const task = pdfjs.getDocument({ data })
  try {
    return await withTimeout(
      (async () => {
        const page = await (await task.promise).getPage(1)
        const vp1 = page.getViewport({ scale: 1 })
        const scale = side / (fill ? Math.min(vp1.width, vp1.height) : Math.max(vp1.width, vp1.height))
        const viewport = page.getViewport({ scale: Math.min(scale, Math.sqrt(MAX_PAGE_PIXELS / (vp1.width * vp1.height))) })
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.floor(viewport.width))
        canvas.height = Math.max(1, Math.floor(viewport.height))
        await page.render({ canvas, viewport, background: '#ffffff' }).promise
        return canvas
      })(),
      PDF_RENDER_TIMEOUT_MS
    )
  } finally {
    void task.destroy()
  }
}

async function pdfThumb(blob: Blob): Promise<string | undefined> {
  if (blob.size > THUMB_MAX_IMAGE_BYTES) return undefined
  const canvas = await drawPdfPage(blob, THUMB_MAX_DIM, false)
  return canvasToDataUrl(canvas)
}

/** Images we can draw a thumbnail of (raster formats, and SVG via decodeImage). */
function isThumbImage(mime: string): boolean {
  return mime.startsWith('image/')
}

/** Files that get a drawn thumbnail when they have none: images and PDFs. */
function isDrawable(meta: FileMeta): boolean {
  return isThumbImage(meta.mime) || isPdfFile(meta.mime, meta.name)
}

/** Best-effort thumbnail for an upload; undefined when not applicable. */
export async function makeThumbnail(file: Blob, mime: string, name = ''): Promise<string | undefined> {
  try {
    if (isThumbImage(mime)) return await imageThumb(file, mime)
    if (mime.startsWith('video/')) return await videoThumb(file)
    if (isPdfFile(mime, name)) return await pdfThumb(file)
  } catch {
    // unsupported codec/format — the file just keeps its type icon
  }
  return undefined
}

/** Only ever render our own raster data URLs. */
function isSafeThumb(t: string | undefined): t is string {
  return !!t && /^data:image\/(webp|jpeg|png);base64,/.test(t)
}

// Legacy files (uploaded before thumbnails existed): images up to 25 MB get a
// thumbnail generated lazily, one at a time, and saved on this device.
const LEGACY_MAX_BYTES = 25 * 1024 * 1024
const legacyCache = new Map<string, string | null>()
let legacyChain: Promise<unknown> = Promise.resolve()

export type BytesLoader = (
  meta: FileMeta,
  onProgress?: (msg: string, pct?: number) => void
) => Promise<Uint8Array>

// Grid tiles are far larger than the 96px manifest thumbnail, so visible
// image tiles also get a sharper local preview decoded from the file itself.
// Made one at a time, saved on this device (thumbStore.ts), never uploaded.
const HIRES_DIM = 480
const HIRES_MAX_BYTES = 25 * 1024 * 1024
const HIRES_CACHE_MAX = 300
const hiresCache = new Map<string, string | null>()
let hiresChain: Promise<unknown> = Promise.resolve()

async function hiresThumb(blob: Blob, mime: string, name: string): Promise<Blob | null> {
  if (isPdfFile(mime, name)) {
    const page = await drawPdfPage(blob, HIRES_DIM, true)
    return new Promise<Blob | null>((r) => page.toBlob(r, 'image/jpeg', 0.85))
  }
  const probe = await decodeImage(blob, mime)
  // vector art is drawn at the target size (it may state a tiny one)
  const scale = mime === SVG_MIME
    ? HIRES_DIM / Math.min(probe.width, probe.height)
    : Math.min(1, HIRES_DIM / Math.min(probe.width, probe.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(probe.width * scale))
  canvas.height = Math.max(1, Math.round(probe.height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    probe.close()
    return null
  }
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(probe.source, 0, 0, canvas.width, canvas.height)
  probe.close()
  // PNG keeps an SVG's transparent background (JPEG would turn it black)
  return mime === SVG_MIME
    ? new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'))
    : new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.85))
}

function rememberHires(id: string, url: string | null) {
  hiresCache.set(id, url)
  if (hiresCache.size > HIRES_CACHE_MAX) {
    const [oldId, oldUrl] = hiresCache.entries().next().value as [string, string | null]
    hiresCache.delete(oldId)
    if (oldUrl) URL.revokeObjectURL(oldUrl)
  }
}

export function FileThumb({
  meta,
  load,
  fallback,
  className = 'fthumb',
  hiRes = false,
}: {
  meta: FileMeta
  load: BytesLoader
  fallback: ReactNode
  className?: string
  /** also render a sharp preview from the file itself (grid tiles) */
  hiRes?: boolean
}) {
  const [lazy, setLazy] = useState<string | null | undefined>(
    legacyCache.get(meta.id)
  )
  const [sharp, setSharp] = useState<string | null | undefined>(hiresCache.get(meta.id))
  const imgRef = useRef<HTMLElement | null>(null)

  const wantSharp =
    hiRes && isDrawable(meta) && meta.size <= HIRES_MAX_BYTES && sharp === undefined
  useEffect(() => {
    const el = imgRef.current
    if (!wantSharp || !el) return
    let alive = true
    let queued = false
    const io = new IntersectionObserver(
      async (entries) => {
        if (queued || !entries.some((e) => e.isIntersecting)) return
        queued = true
        io.disconnect()
        const key = thumbKey('sharp', meta.rootHashes)
        // saved on this device: no download, and no waiting behind one
        const saved = await getSavedThumb(key)
        if (saved instanceof Blob) {
          if (!hiresCache.has(meta.id)) rememberHires(meta.id, URL.createObjectURL(saved))
          if (alive) setSharp(hiresCache.get(meta.id) ?? null)
          return
        }
        hiresChain = hiresChain.then(async () => {
          if (!alive) return
          if (!hiresCache.has(meta.id)) {
            let url: string | null = null
            try {
              const bytes = await load(meta)
              const out = await hiresThumb(new Blob([bytes as unknown as BlobPart], { type: meta.mime }), meta.mime, meta.name)
              if (out) {
                url = URL.createObjectURL(out)
                void saveThumb(key, out)
              }
            } catch (err) {
              console.warn(`[thumbs] sharp preview failed for ${meta.name} (${meta.mime}, ${meta.size} B):`, err)
              url = null
            }
            rememberHires(meta.id, url)
          }
          if (alive) setSharp(hiresCache.get(meta.id) ?? null)
        })
      },
      { rootMargin: '200px' }
    )
    io.observe(el)
    return () => {
      alive = false
      io.disconnect()
    }
  }, [wantSharp, meta, load, lazy])

  useEffect(() => {
    if (isSafeThumb(meta.thumb) || legacyCache.has(meta.id)) return
    if (!isDrawable(meta) || meta.size > LEGACY_MAX_BYTES) return
    if (hiRes && meta.size <= HIRES_MAX_BYTES) return // the sharp preview covers it
    let alive = true
    const key = thumbKey('small', meta.rootHashes)
    void getSavedThumb(key).then((saved) => {
      if (typeof saved === 'string' && isSafeThumb(saved)) {
        legacyCache.set(meta.id, saved)
        if (alive) setLazy(saved)
        return
      }
      legacyChain = legacyChain.then(async () => {
        if (!alive || legacyCache.has(meta.id)) return
        let t: string | null = null
        try {
          const bytes = await load(meta)
          const blob = new Blob([bytes as unknown as BlobPart], { type: meta.mime })
          t = (isPdfFile(meta.mime, meta.name) ? await pdfThumb(blob) : await imageThumb(blob, meta.mime)) ?? null
          if (t) void saveThumb(key, t)
        } catch (err) {
          console.warn(`[thumbs] thumbnail failed for ${meta.name} (${meta.mime}, ${meta.size} B):`, err)
          t = null
        }
        legacyCache.set(meta.id, t)
        if (alive) setLazy(t)
      })
    })
    return () => {
      alive = false
    }
  }, [meta, load, hiRes])

  // a PDF's page is shown from its top (the title), and a grid tile says it's a PDF
  const pdf = isPdfFile(meta.mime, meta.name)
  const cls = pdf ? `${className} thumb-page` : className
  const badge = pdf && hiRes ? <span className="tile-badge tile-badge-pdf" aria-hidden="true">{t("format.mime.pdf")}</span> : null
  if (sharp) return <><img className={cls} src={sharp} alt="" />{badge}</>
  const src = isSafeThumb(meta.thumb) ? meta.thumb : lazy ?? undefined
  if (!isSafeThumb(src)) {
    return wantSharp ? <span ref={imgRef} className="thumb-pending">{fallback}</span> : <>{fallback}</>
  }
  return <><img ref={(el) => { imgRef.current = el }} className={cls} src={src} alt="" loading="lazy" />{badge}</>
}

// ─── Preview ──────────────────────────────────────────────────────────

const PREVIEW_MAX_BYTES = 100 * 1024 * 1024
const TEXT_MAX_BYTES = 2 * 1024 * 1024
const TEXT_EXTS = [
  'txt', 'md', 'csv', 'json', 'log', 'yml', 'yaml', 'toml', 'xml', 'ini',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'py', 'rs', 'go', 'c', 'h', 'cpp', 'java',
  'sh', 'css', 'sql', 'sol',
]
const HTML_EXTS = ['html', 'htm', 'xhtml']
const MARKDOWN_EXTS = ['md', 'markdown']

type Kind = 'image' | 'video' | 'audio' | 'pdf' | 'html' | 'markdown' | 'text' | 'none'

function previewKind(meta: FileMeta, data?: Uint8Array): Kind {
  const ext = meta.name.split('.').pop()?.toLowerCase() ?? ''
  const m = meta.mime
  if (m.startsWith('image/')) return 'image'
  if (m.startsWith('video/')) return 'video'
  if (m.startsWith('audio/')) return 'audio'
  if (m === 'application/pdf' || ext === 'pdf') {
    // only hand bytes to the PDF viewer if they really are a PDF
    if (!data) return 'pdf'
    const head = new TextDecoder().decode(data.subarray(0, 5))
    return head === '%PDF-' ? 'pdf' : 'none'
  }
  if ((m === 'text/html' || HTML_EXTS.includes(ext)) && meta.size <= TEXT_MAX_BYTES) return 'html'
  if ((m === 'text/markdown' || MARKDOWN_EXTS.includes(ext)) && meta.size <= TEXT_MAX_BYTES) return 'markdown'
  if ((m.startsWith('text/') || m.includes('json') || TEXT_EXTS.includes(ext)) && meta.size <= TEXT_MAX_BYTES) {
    return 'text'
  }
  return 'none'
}

/** Can this file be previewed at all (before downloading it)? */
export function canPreview(meta: FileMeta): boolean {
  return meta.size <= PREVIEW_MAX_BYTES && previewKind(meta) !== 'none'
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function PreviewModal({
  meta,
  load,
  onDownload,
  onClose,
}: {
  meta: FileMeta
  load: BytesLoader
  onDownload: (data: Uint8Array) => void
  onClose: () => void
}) {
  const [data, setData] = useState<Uint8Array | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [progress, setProgress] = useState<string>('Fetching from 0G…')
  const [url, setUrl] = useState<string | null>(null)
  const [text, setText] = useState<string | null>(null)
  const tooBig = meta.size > PREVIEW_MAX_BYTES

  useEffect(() => {
    if (tooBig) return
    let alive = true
    load(meta, (msg, pct) => {
      if (alive) setProgress(pct !== undefined ? `Downloading & decrypting… ${pct}%` : msg)
    })
      .then((bytes) => {
        if (alive) setData(bytes)
      })
      .catch((err) => {
        if (alive) setError((err as Error).message)
      })
    return () => {
      alive = false
    }
  }, [meta, load, tooBig])

  const kind = data ? previewKind(meta, data) : previewKind(meta)

  useEffect(() => {
    if (!data) return
    if (kind === 'text' || kind === 'html' || kind === 'markdown') {
      setText(new TextDecoder('utf-8', { fatal: false }).decode(data))
      return
    }
    if (kind === 'none') return
    // HTML never gets an object URL (a blob: URL would run with the app's
    // origin): it's shown from its text, sandboxed (HtmlPreview.tsx). Only
    // media types and verified PDFs get one.
    const type = kind === 'pdf' ? 'application/pdf' : meta.mime
    const u = URL.createObjectURL(new Blob([data as unknown as BlobPart], { type }))
    setUrl(u)
    return () => URL.revokeObjectURL(u)
  }, [data, kind, meta.mime])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  let body: ReactNode
  if (tooBig) {
    body = <p className="preview-note">{t("legacy.preview.too_large_to_preview")}{fmtSize(meta.size)}{t("legacy.preview.download_it_instead")}</p>
  } else if (error) {
    body = <p className="error-text"><Icon name="alert" />{error}</p>
  } else if (!data) {
    body = (
      <div className="preview-loading">
        <span className="spinner" aria-hidden="true" />
        <span>{progress}</span>
      </div>
    )
  } else if (kind === 'text' && text !== null) {
    body = <pre className="preview-text">{text}</pre>
  } else if (kind === 'html' && text !== null) {
    body = <HtmlPreview source={text} name={meta.name} />
  } else if (kind === 'markdown' && text !== null) {
    body = <MarkdownPreview source={text} name={meta.name} />
  } else if (kind === 'none' || !url) {
    body = <p className="preview-note">{t("preview.unsupportedShort")}</p>
  } else if (kind === 'image') {
    body = <img className="preview-media" src={url} alt={meta.name} />
  } else if (kind === 'video') {
    body = <video className="preview-media" src={url} controls autoPlay={false} />
  } else if (kind === 'audio') {
    body = <audio className="preview-audio" src={url} controls />
  } else {
    body = drawsPdfPages() ? <PdfPages data={data} name={meta.name} /> : <iframe className="preview-pdf" src={url} title={meta.name} />
  }

  return (
    <div className="modal-backdrop" {...closeOnBackdrop(onClose)}>
      <div className="modal preview-modal" onClick={(e) => e.stopPropagation()}>
        <div className="preview-head">
          <div className="preview-title">
            <span className="preview-name">{meta.name}</span>
            <span className="muted">{fmtSize(meta.size)}</span>
          </div>
          <div className="preview-actions">
            <button className="btn small" disabled={!data} onClick={() => data && onDownload(data)}>
              {t("common.download")}
            </button>
            <button className="btn small icon-only" onClick={onClose} aria-label={t("preview.close")}>
              <Icon name="close" />
            </button>
          </div>
        </div>
        <div className="preview-body">{body}</div>
      </div>
    </div>
  )
}
