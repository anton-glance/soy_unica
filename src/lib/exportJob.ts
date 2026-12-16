import { buildExport, type OutFile, type Tables } from './exportBuild'
import { ZipBuilder, crc32 } from './zip'
import type { ExportFile } from '../../shared/exportPaths'

/**
 * «Descargar todo», del lado de la tableta.
 *
 *   1. Los datos: cada tabla en páginas de 500 renglones.
 *   2. Las fotos: de una en una, y cada una se guarda en IndexedDB en cuanto
 *      llega. Si se cierra la pestaña, se va la señal o se apaga la tableta, al
 *      volver a tocar «Descargar todo» las que ya están no se vuelven a bajar:
 *      sigue donde se quedó.
 *   3. Los Excel, el índice y el LEEME se arman aquí mismo.
 *   4. El ZIP se arma como un Blob hecho de pedazos (las fotos se quedan en
 *      disco) y se descarga.
 *
 * Cada petición se reintenta sola: con espera creciente si falla, y si no hay
 * red, esperando a que regrese. Nada de esto usa la caché de lecturas de
 * `api.ts`: llenaría el almacenamiento local con la base entera.
 */

export interface Progress {
  phase: 'data' | 'photos' | 'building' | 'zip' | 'done'
  label: string
  /** 0–1 de todo el trabajo, para la barra. */
  fraction: number
  photosDone: number
  photosTotal: number
  bytesDone: number
  bytesTotal: number
}

// ───────────────────────────────────────────────────────────── IndexedDB ──
const DB_NAME = 'su-export'
const PHOTOS = 'photos'
interface StoredPhoto { id: string; blob: Blob; crc: number }

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => { req.result.createObjectStore(PHOTOS, { keyPath: 'id' }) }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('No se pudo abrir el almacenamiento del navegador.'))
  })
}

function tx<T>(db: IDBDatabase, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = run(db.transaction(PHOTOS, mode).objectStore(PHOTOS))
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('Falló el almacenamiento del navegador.'))
  })
}

/** Cuántas fotos ya están guardadas de un intento anterior. */
export async function cachedPhotoCount(): Promise<number> {
  try {
    const db = await openDb()
    try { return await tx(db, 'readonly', (s) => s.count()) } finally { db.close() }
  } catch {
    return 0
  }
}

/** Borra las fotos guardadas en la tableta (no toca nada del sistema). */
export async function clearPhotoCache(): Promise<void> {
  const db = await openDb()
  try { await tx(db, 'readwrite', (s) => s.clear()) } finally { db.close() }
}

// ─────────────────────────────────────────────────────────────── la red ──
export class ExportError extends Error {}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = window.setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { window.clearTimeout(timer); reject(new DOMException('Pausado', 'AbortError')) }, { once: true })
})

const waitOnline = (signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (navigator.onLine) { resolve(); return }
  const done = () => { window.removeEventListener('online', done); resolve() }
  window.addEventListener('online', done)
  signal?.addEventListener('abort', () => { window.removeEventListener('online', done); reject(new DOMException('Pausado', 'AbortError')) }, { once: true })
})

/**
 * Una petición que insiste. Errores 4xx (sesión vencida, no es la dueña, ya no
 * existe) no se reintentan: se reportan. Todo lo demás —sin red, 5xx, corte a
 * media descarga— se reintenta con espera creciente, hasta 8 veces seguidas.
 */
async function fetchRetry(path: string, signal?: AbortSignal, onWait?: (msg: string) => void, init?: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    await waitOnline(signal)
    try {
      const res = await fetch(`/api${path}`, { credentials: 'same-origin', signal, ...init })
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)) return res
      throw new Error(`HTTP ${res.status}`)
    } catch (err) {
      if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) throw err
      if (attempt >= 7) throw new ExportError('Se perdió la conexión varias veces seguidas. Toca «Continuar» cuando haya buena señal: lo ya descargado se conserva.')
      onWait?.('Conexión inestable, reintentando…')
      await sleep(Math.min(30_000, 1000 * 2 ** attempt), signal)
    }
  }
}

async function json<T>(path: string, signal?: AbortSignal, onWait?: (msg: string) => void): Promise<T> {
  const res = await fetchRetry(path, signal, onWait)
  const body = await res.json().catch(() => ({})) as T & { error?: string }
  if (!res.ok) throw new ExportError(body.error ?? `No se pudo leer ${path}.`)
  return body
}

// ───────────────────────────────────────────────────────────── los datos ──
export async function fetchAllData(signal?: AbortSignal, onProgress?: (label: string, fraction: number) => void): Promise<{ tables: Tables; files: ExportFile[]; bytes: number }> {
  const summary = await json<{ counts: Record<string, number>; files: number; bytes: number }>('/export/summary', signal)
  const totalRows = Object.values(summary.counts).reduce((a, b) => a + b, 0) + summary.files || 1
  let done = 0
  const tables: Tables = {}
  for (const table of Object.keys(summary.counts)) {
    const rows: Record<string, unknown>[] = []
    let after: number | null = 0
    while (after !== null) {
      const page: { rows: Record<string, unknown>[]; next: number | null } =
        await json(`/export/rows/${table}?after=${after}&limit=500`, signal, (m) => onProgress?.(m, done / totalRows))
      rows.push(...page.rows)
      done += page.rows.length
      onProgress?.(`Leyendo ${table} (${rows.length})`, done / totalRows)
      after = page.next
    }
    tables[table] = rows
  }
  const files: ExportFile[] = []
  let cursor: string | null = ''
  while (cursor !== null) {
    const page: { files: ExportFile[]; next: string | null } = await json(`/export/files?after=${encodeURIComponent(cursor)}&limit=500`, signal)
    files.push(...page.files)
    done += page.files.length
    onProgress?.(`Leyendo la lista de fotos (${files.length})`, done / totalRows)
    cursor = page.next
  }
  return { tables, files, bytes: summary.bytes }
}

// ─────────────────────────────────────────────────── descargar todo (ZIP) ──
const PHOTO_CONCURRENCY = 4
const PROGRESS_KEY = 'su:export-progress'

/** Hasta dónde llegó una descarga que no terminó (para mostrar su barra). */
export function savedProgress(): Progress | null {
  try {
    const raw = localStorage.getItem(PROGRESS_KEY)
    return raw ? JSON.parse(raw) as Progress : null
  } catch {
    return null
  }
}

export function exportFolderName(at = new Date()): string {
  const d = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`
  return `SoyUnica-respaldo-${d}`
}

export async function downloadAll(onProgress: (p: Progress) => void, signal: AbortSignal): Promise<{ blob: Blob; name: string; missing: string[] }> {
  const at = new Date()
  const base = { photosDone: 0, photosTotal: 0, bytesDone: 0, bytesTotal: 0 }
  const report = (p: Partial<Progress> & Pick<Progress, 'phase' | 'label' | 'fraction'>) => {
    const full = { ...base, ...p }
    // Lo que va, para que una descarga cortada muestre su barra al volver.
    try { localStorage.setItem(PROGRESS_KEY, JSON.stringify(full)) } catch { /* sin espacio, ni modo */ }
    onProgress(full)
  }

  // 1. Datos (≈5 % de la barra).
  const { tables, files } = await fetchAllData(signal, (label, f) => report({ phase: 'data', label, fraction: 0.05 * f }))

  // 2. Fotos (≈85 %): sólo las que todavía no están en la tableta.
  const db = await openDb()
  const missing: string[] = []
  try {
    const have = new Set(await tx(db, 'readonly', (s) => s.getAllKeys()) as string[])
    const total = files.length
    const bytesTotal = files.reduce((a, f) => a + f.bytes, 0) || 1
    let photosDone = files.filter((f) => have.has(f.id)).length
    let bytesDone = files.filter((f) => have.has(f.id)).reduce((a, f) => a + f.bytes, 0)
    const queue = files.filter((f) => !have.has(f.id))
    let waitMsg = ''
    const tick = () => report({
      phase: 'photos',
      label: waitMsg || `Fotos: ${photosDone.toLocaleString('es-MX')} de ${total.toLocaleString('es-MX')}`,
      fraction: 0.05 + 0.85 * (bytesDone / bytesTotal), photosDone, photosTotal: total, bytesDone, bytesTotal,
    })
    tick()

    const worker = async () => {
      for (;;) {
        const f = queue.shift()
        if (!f) return
        const res = await fetchRetry(`/export/file/${encodeURIComponent(f.id)}`, signal, (m) => { waitMsg = m; tick() })
        waitMsg = ''
        if (res.status === 404) { missing.push(f.id); photosDone++; bytesDone += f.bytes; tick(); continue }
        if (!res.ok) throw new ExportError(((await res.json().catch(() => ({}))) as { error?: string }).error ?? 'No se pudo descargar una foto.')
        const buf = new Uint8Array(await res.arrayBuffer())
        const record: StoredPhoto = { id: f.id, blob: new Blob([buf], { type: f.mime }), crc: crc32(buf) }
        await tx(db, 'readwrite', (s) => s.put(record))
        photosDone++
        bytesDone += f.bytes
        tick()
      }
    }
    await Promise.all(Array.from({ length: PHOTO_CONCURRENCY }, worker))

    // 3. Los Excel (≈5 %).
    const built = await buildExport(tables, files, at, (label) => report({ phase: 'building', label: `Armando ${label}`, fraction: 0.92 }))

    // 4. El ZIP.
    report({ phase: 'zip', label: 'Armando el archivo ZIP…', fraction: 0.97 })
    const root = exportFolderName(at)
    const zip = new ZipBuilder()
    for (const out of built.files) zip.addBytes(`${root}/${out.path}`, out.bytes, at)
    for (const photo of [...built.photos].sort((a, b) => a.path.localeCompare(b.path))) {
      const stored = await tx(db, 'readonly', (s) => s.get(photo.id)) as StoredPhoto | undefined
      if (!stored) continue
      zip.add(`${root}/${photo.path}`, stored.blob, stored.crc, new Date(photo.created_at))
    }
    if (missing.length > 0) {
      zip.addBytes(`${root}/FOTOS QUE FALTAN.txt`, new TextEncoder().encode(
        `Estas fotos aparecen en el sistema pero ya no estaban guardadas (por ejemplo, las borró la retención):\n\n${missing.join('\n')}\n`))
    }
    const blob = zip.finish()
    // Las que no estaban se avisan, para que la limpieza quite sus renglones.
    if (missing.length > 0) {
      await fetch('/api/export/missing', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: missing }),
      }).catch(() => undefined)
    }
    onProgress({ ...base, phase: 'done', label: 'Listo', fraction: 1, photosDone: total, photosTotal: total })
    localStorage.removeItem(PROGRESS_KEY)
    return { blob, name: `${root}.zip`, missing }
  } finally {
    db.close()
  }
}

/** Entrega el Blob como descarga del navegador. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 120_000)
}

// ─────────────────────────────────────── hojas para el respaldo en Drive ──
/**
 * La parte del respaldo semanal que no son fotos: los mismos Excel, CSV y LEEME
 * de «Descargar todo». Se arman aquí y se suben uno por uno al Worker, que los
 * pasa a Drive (las fotos las sube el propio Worker, solas, cada 10 minutos).
 */
/** El lunes de la semana (AAAA-MM-DD): una carpeta de copia por semana, no por día. */
function weekOf(at: Date): string {
  const d = new Date(at.getFullYear(), at.getMonth(), at.getDate() - ((at.getDay() + 6) % 7))
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export async function uploadSheetsToDrive(onProgress: (label: string, fraction: number) => void, signal?: AbortSignal): Promise<number> {
  const at = new Date()
  const { tables, files } = await fetchAllData(signal, (_label, f) => onProgress('Preparando las hojas…', 0.4 * f))
  const built = await buildExport(tables, files, at, () => onProgress('Preparando las hojas…', 0.45))
  const outs: OutFile[] = built.files
  // La carpeta de la semana primero (y la mudanza de las fotos, si es semana nueva).
  const begin = await fetchRetry(`/gdrive/begin?week=${weekOf(at)}`, signal, undefined, { method: 'POST' })
  if (!begin.ok) throw new ExportError(((await begin.json().catch(() => ({}))) as { error?: string }).error ?? 'No se pudo preparar el respaldo.')
  for (const [i, out] of outs.entries()) {
    onProgress(`Subiendo hojas: ${i + 1} de ${outs.length}`, 0.5 + 0.5 * (i / outs.length))
    const res = await fetchRetry(`/gdrive/sheet?path=${encodeURIComponent(out.path)}&week=${weekOf(at)}`, signal, undefined, {
      method: 'POST', body: out.bytes as BlobPart as BodyInit, headers: { 'Content-Type': 'application/octet-stream' },
    })
    if (!res.ok) throw new ExportError(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `No se pudo subir ${out.path}.`)
  }
  const done = await fetchRetry('/gdrive/sheets-done', signal, undefined, { method: 'POST' })
  if (!done.ok) throw new ExportError('No se pudo registrar el respaldo.')
  return outs.length
}
