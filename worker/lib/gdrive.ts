import { all, one, run, stmt } from './db'
import type { Env } from './env'
import { fromBase64Url, toBase64Url } from './crypto'
import { DRIVE_ROOT, exportFileSql, filePath, type ExportFile } from '../../shared/exportPaths'
import { UNLINKED } from './files'

/**
 * Google Drive, sin librerías: OAuth con «refresh token» guardado en la base y
 * la API REST de Drive v3.
 *
 * El permiso es `drive.file`: el sistema sólo ve y toca lo que él mismo creó
 * (la carpeta «Soy Única - respaldo» y lo de adentro), nunca el resto del Drive
 * de la cuenta. Es además un permiso que Google no manda a revisión.
 *
 * Plan gratuito de Cloudflare: cada invocación tiene ~10 ms de CPU y 50
 * peticiones externas. Por eso las fotos se suben en tandas chicas y el
 * presupuesto de peticiones se cuenta (`Budget`).
 */

const SCOPES = 'https://www.googleapis.com/auth/drive.file openid email'
const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const FOLDER_MIME = 'application/vnd.google-apps.folder'

export class DriveError extends Error {
  constructor(message: string, readonly status = 0) { super(message) }
}

/** Cuenta las peticiones externas de esta invocación (el plan gratuito permite 50). */
export class Budget {
  used = 0
  constructor(readonly max = 45) {}
  get left(): number { return this.max - this.used }
  async fetch(input: string, init?: RequestInit): Promise<Response> {
    if (this.used >= this.max) throw new DriveError('presupuesto de peticiones agotado')
    this.used++
    return fetch(input, init)
  }
}

export function driveConfigured(env: Env): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET)
}

// ───────────────────────────────────────────── cifrado del refresh token ──
async function tokenKey(secret: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${secret}:gdrive-refresh-token`))
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

async function seal(secret: string, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await tokenKey(secret), new TextEncoder().encode(plain))
  const out = new Uint8Array(12 + ct.byteLength)
  out.set(iv)
  out.set(new Uint8Array(ct), 12)
  return toBase64Url(out)
}

async function unseal(secret: string, sealed: string): Promise<string> {
  const bytes = fromBase64Url(sealed)
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, await tokenKey(secret), bytes.slice(12))
  return new TextDecoder().decode(plain)
}

// ───────────────────────────────────────────────────────────── OAuth ──
/** El `state` de OAuth: quién empezó la conexión, firmado, válido 15 minutos. */
async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return toBase64Url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)))
}

export async function makeState(secret: string, userId: number, now = Date.now()): Promise<string> {
  const data = `${userId}.${now}`
  return `${data}.${await hmac(secret, `gdrive:${data}`)}`
}

export async function checkState(secret: string, state: string, userId: number, now = Date.now()): Promise<boolean> {
  const [uid, ts, sig] = state.split('.')
  if (!uid || !ts || !sig || Number(uid) !== userId) return false
  if (now - Number(ts) > 15 * 60_000) return false
  return (await hmac(secret, `gdrive:${uid}.${ts}`)) === sig
}

export function authUrl(env: Env, redirectUri: string, state: string): string {
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID ?? '', redirect_uri: redirectUri, response_type: 'code', scope: SCOPES,
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
  })
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`
}

function emailFromIdToken(idToken: string | undefined): string | null {
  const payload = idToken?.split('.')[1]
  if (!payload) return null
  try {
    return (JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as { email?: string }).email ?? null
  } catch {
    return null
  }
}

/** Cambia el código de Google por el refresh token y lo guarda. */
export async function completeConnection(env: Env, code: string, redirectUri: string, userId: number): Promise<string | null> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: env.GOOGLE_CLIENT_ID ?? '', client_secret: env.GOOGLE_CLIENT_SECRET ?? '',
      redirect_uri: redirectUri, grant_type: 'authorization_code',
    }),
  })
  const body = await res.json() as { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string; error_description?: string }
  if (!res.ok || !body.refresh_token) {
    throw new DriveError(body.error_description ?? 'Google no entregó el permiso. Vuelve a intentar y acepta todos los permisos.')
  }
  const email = emailFromIdToken(body.id_token)
  const previous = await one<{ email: string | null }>(env.DB, `SELECT email FROM gdrive_auth WHERE id = 1`)
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const sealed = await seal(env.JWT_SECRET, body.refresh_token)

  // Otra cuenta de Google: lo de la anterior no existe en esta. Se vuelve a
  // subir todo y se olvidan las carpetas conocidas.
  const otherAccount = previous && previous.email !== email
  await env.DB.batch([
    stmt(env.DB,
      `INSERT INTO gdrive_auth (id, email, refresh_token_enc, access_token, access_expires_at, connected_at, connected_by, last_error, last_error_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, NULL, NULL)
       ON CONFLICT (id) DO UPDATE SET email = excluded.email, refresh_token_enc = excluded.refresh_token_enc,
         access_token = excluded.access_token, access_expires_at = excluded.access_expires_at,
         connected_at = excluded.connected_at, connected_by = excluded.connected_by, last_error = NULL, last_error_at = NULL`,
      email, sealed, body.access_token ?? null, Date.now() + (body.expires_in ?? 0) * 1000, now, userId),
    ...(otherAccount
      ? [
          stmt(env.DB, `DELETE FROM gdrive_items`),
          stmt(env.DB, `UPDATE files SET archived_at = NULL, archive_ref = NULL WHERE archive_ref IS NOT NULL`),
          stmt(env.DB, `UPDATE gdrive_auth SET last_sheets_at = NULL, last_photo_at = NULL WHERE id = 1`),
        ]
      : []),
  ])
  return email
}

/** Desconectar: se le avisa a Google y se borra el permiso. Lo ya subido se queda en Drive. */
export async function disconnect(env: Env): Promise<void> {
  const row = await one<{ refresh_token_enc: string | null }>(env.DB, `SELECT refresh_token_enc FROM gdrive_auth WHERE id = 1`)
  if (row?.refresh_token_enc) {
    try {
      const token = await unseal(env.JWT_SECRET, row.refresh_token_enc)
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: 'POST' })
    } catch {
      // Si Google no contesta, igual se olvida aquí: el permiso queda inútil.
    }
  }
  await run(env.DB, `UPDATE gdrive_auth SET refresh_token_enc = NULL, access_token = NULL, access_expires_at = NULL WHERE id = 1`)
}

async function accessToken(env: Env, budget: Budget): Promise<string> {
  const row = await one<{ refresh_token_enc: string | null; access_token: string | null; access_expires_at: number | null }>(
    env.DB, `SELECT refresh_token_enc, access_token, access_expires_at FROM gdrive_auth WHERE id = 1`)
  if (!row?.refresh_token_enc) throw new DriveError('Google Drive no está conectado.')
  if (row.access_token && (row.access_expires_at ?? 0) > Date.now() + 120_000) return row.access_token

  const res = await budget.fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID ?? '', client_secret: env.GOOGLE_CLIENT_SECRET ?? '',
      refresh_token: await unseal(env.JWT_SECRET, row.refresh_token_enc), grant_type: 'refresh_token',
    }),
  })
  const body = await res.json() as { access_token?: string; expires_in?: number; error?: string }
  if (!res.ok || !body.access_token) {
    // invalid_grant = la cuenta quitó el permiso o el token caducó: hay que reconectar.
    throw new DriveError(body.error === 'invalid_grant'
      ? 'Google retiró el permiso. Vuelve a conectar Google Drive en Ajustes.'
      : 'No se pudo renovar el permiso de Google.', res.status)
  }
  await run(env.DB, `UPDATE gdrive_auth SET access_token = ?, access_expires_at = ? WHERE id = 1`,
    body.access_token, Date.now() + (body.expires_in ?? 3600) * 1000)
  return body.access_token
}

// ──────────────────────────────────────────────────────────── carpetas ──
const q = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")

async function driveJson<T>(budget: Budget, token: string, url: string, init: RequestInit = {}): Promise<T> {
  const res = await budget.fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } })
  const body = await res.json().catch(() => ({})) as T & { error?: { message?: string } }
  if (!res.ok) throw new DriveError(body.error?.message ?? `Drive respondió ${res.status}`, res.status)
  return body
}

/** El id en Drive de una carpeta del respaldo, creándola (y sus padres) si hace falta. */
async function ensureFolder(env: Env, budget: Budget, token: string, path: string): Promise<string> {
  const full = path ? `${DRIVE_ROOT}/${path}` : DRIVE_ROOT
  const cached = await one<{ drive_id: string }>(env.DB, `SELECT drive_id FROM gdrive_items WHERE path = ?`, full)
  if (cached) return cached.drive_id

  const segments = full.split('/')
  const name = segments.pop() as string
  const parent = segments.length === 0 ? 'root' : await ensureFolder(env, budget, token, segments.slice(1).join('/'))

  // Antes de crearla se busca: si la caché se perdió, no se duplica.
  const found = await driveJson<{ files: { id: string }[] }>(budget, token,
    `${API}/files?${new URLSearchParams({ q: `name = '${q(name)}' and '${parent}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`, fields: 'files(id)', pageSize: '1' })}`)
  const id = found.files[0]?.id ?? (await driveJson<{ id: string }>(budget, token, `${API}/files?fields=id`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parent] }),
  })).id
  await run(env.DB, `INSERT OR REPLACE INTO gdrive_items (path, drive_id, is_folder) VALUES (?, ?, 1)`, full, id)
  return id
}

/** Si alguien borró una carpeta en Drive, se olvida para volver a crearla. */
async function forgetFolder(env: Env, path: string): Promise<void> {
  const full = `${DRIVE_ROOT}/${path}`
  await run(env.DB, `DELETE FROM gdrive_items WHERE path = ? OR path LIKE ?`, full, `${full}/%`)
}

function splitPath(path: string): [string, string] {
  const i = path.lastIndexOf('/')
  return i === -1 ? ['', path] : [path.slice(0, i), path.slice(i + 1)]
}

/** Sube un archivo nuevo (multipart: metadatos + contenido en una sola petición). */
async function createFile(budget: Budget, token: string, parent: string, name: string, mime: string, bytes: ArrayBuffer): Promise<string> {
  const boundary = `su${crypto.randomUUID()}`
  const meta = JSON.stringify({ name, parents: [parent] })
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`,
    `--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`, bytes, `\r\n--${boundary}--`,
  ])
  const out = await driveJson<{ id: string }>(budget, token, `${UPLOAD}/files?uploadType=multipart&fields=id`, {
    method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body,
  })
  return out.id
}

// ───────────────────────────────────────────────────────────── fotos ──
export interface PhotoRun { uploaded: number; pending: number; error: string | null }

async function pendingPhotos(env: Env): Promise<number> {
  return (await one<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM files f WHERE f.archived_at IS NULL AND NOT (${UNLINKED})`))?.n ?? 0
}

/**
 * Una tanda de fotos a Drive. La llaman el cron (cada 10 minutos) y el botón
 * «Respaldar ahora» (en bucle, mientras Ajustes está abierto). Cada foto
 * subida se sella en `files.archived_at`, que es también lo que la retención
 * pide antes de poder borrar una foto vieja.
 */
export async function runPhotoBatch(env: Env, maxPhotos = 30): Promise<PhotoRun> {
  if (!driveConfigured(env)) return { uploaded: 0, pending: 0, error: null }
  const auth = await one<{ refresh_token_enc: string | null }>(env.DB, `SELECT refresh_token_enc FROM gdrive_auth WHERE id = 1`)
  if (!auth?.refresh_token_enc) return { uploaded: 0, pending: await pendingPhotos(env), error: null }

  const budget = new Budget()
  let uploaded = 0
  const stamp = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  try {
    const token = await accessToken(env, budget)
    const rows = await all<ExportFile & { r2_key: string }>(env.DB,
      exportFileSql(`f.archived_at IS NULL AND NOT (${UNLINKED})`, 'ORDER BY f.created_at LIMIT ?').replace('SELECT f.id,', 'SELECT f.r2_key, f.id,'), maxPhotos)

    // 1. Carpetas, de una en una (dos subidas no deben crear la misma carpeta
    //    dos veces), y los bytes de cada foto. Una carpeta nueva cuesta hasta
    //    ~6 peticiones: se para cuando ya no alcanzaría para subir lo juntado.
    const tasks: { row: ExportFile; folder: string; name: string; parent: string; bytes: ArrayBuffer }[] = []
    for (const row of rows) {
      if (budget.left - tasks.length < 8) break
      const object = await env.R2.get(row.r2_key)
      if (!object) {
        // Ya no existe en R2: se marca y la limpieza de residuos lo quita.
        await run(env.DB, `UPDATE files SET archived_at = ?, archive_ref = 'missing' WHERE id = ?`, stamp(), row.id)
        continue
      }
      const [folder, name] = splitPath(filePath(row))
      const parent = await ensureFolder(env, budget, token, folder)
      tasks.push({ row, folder, name, parent, bytes: await object.arrayBuffer() })
    }

    // 2. Las subidas, seis a la vez (el máximo de conexiones simultáneas de un
    //    Worker): antes iban de una en una y el primer respaldo tardaba mucho.
    let next = 0
    const worker = async () => {
      for (;;) {
        const task = tasks[next++]
        if (!task) return
        try {
          const driveId = await createFile(budget, token, task.parent, task.name, task.row.mime, task.bytes)
          await run(env.DB, `UPDATE files SET archived_at = ?, archive_ref = ? WHERE id = ?`, stamp(), driveId, task.row.id)
          uploaded++
        } catch (err) {
          // Alguien borró la carpeta en Drive: se olvida y la próxima tanda la vuelve a crear.
          if (err instanceof DriveError && err.status === 404) { await forgetFolder(env, task.folder); continue }
          throw err
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(6, tasks.length) }, worker))

    await run(env.DB, `UPDATE gdrive_auth SET last_photo_at = ?, last_error = NULL, last_error_at = NULL WHERE id = 1 AND ? > 0`, stamp(), uploaded)
    return { uploaded, pending: await pendingPhotos(env), error: null }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Falló el respaldo.'
    if (!(err instanceof DriveError && message.includes('presupuesto'))) {
      await run(env.DB, `UPDATE gdrive_auth SET last_error = ?, last_error_at = ? WHERE id = 1`, message, stamp())
    }
    return { uploaded, pending: await pendingPhotos(env), error: message }
  }
}

// ─────────────────────────────────────────────────────────────── hojas ──
export const WEEKLY_FOLDER = 'Copias semanales'
/** Cuántas copias semanales se guardan (≈ los últimos 30 días). */
export const WEEKS_KEPT = 4

/** Crea o reemplaza un archivo del respaldo en `path` (relativo a la raíz). */
async function upsertFile(env: Env, budget: Budget, token: string, path: string, mime: string, bytes: ArrayBuffer): Promise<void> {
  const full = `${DRIVE_ROOT}/${path}`
  const [folder, name] = splitPath(path)
  const known = await one<{ drive_id: string }>(env.DB, `SELECT drive_id FROM gdrive_items WHERE path = ?`, full)
  if (known) {
    const res = await budget.fetch(`${UPLOAD}/files/${known.drive_id}?uploadType=media&fields=id`, {
      method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': mime }, body: bytes,
    })
    if (res.ok) return
    if (res.status !== 404) throw new DriveError(`Drive respondió ${res.status} al actualizar ${path}`, res.status)
  }
  let parent = await ensureFolder(env, budget, token, folder)
  let fileId: string
  try {
    fileId = await createFile(budget, token, parent, name, mime, bytes)
  } catch (err) {
    if (!(err instanceof DriveError) || err.status !== 404) throw err
    await forgetFolder(env, folder)
    parent = await ensureFolder(env, budget, token, folder)
    fileId = await createFile(budget, token, parent, name, mime, bytes)
  }
  await run(env.DB, `INSERT OR REPLACE INTO gdrive_items (path, drive_id, is_folder) VALUES (?, ?, 0)`, full, fileId)
}

/**
 * Una hoja (o CSV o el LEEME) del respaldo: se reemplaza la copia vigente y la
 * de la semana en «Copias semanales/AAAA-MM-DD/» (el lunes de esa semana).
 * Sincronizar dos veces la misma semana reemplaza esa copia, no la duplica.
 */
export async function putSheet(env: Env, path: string, week: string, bytes: ArrayBuffer, mime: string): Promise<void> {
  const budget = new Budget()
  const token = await accessToken(env, budget)
  await upsertFile(env, budget, token, path, mime, bytes)
  if (/^\d{4}-\d{2}-\d{2}$/.test(week)) {
    await upsertFile(env, budget, token, `${WEEKLY_FOLDER}/${week}/${path}`, mime, bytes)
  }
}

/**
 * Se quedan sólo las últimas `WEEKS_KEPT` copias semanales; las carpetas más
 * viejas se borran de Drive (las fotos y las hojas vigentes no se tocan).
 */
export async function pruneWeeklyCopies(env: Env): Promise<number> {
  const prefix = `${DRIVE_ROOT}/${WEEKLY_FOLDER}/`
  const weeks = await all<{ path: string; drive_id: string }>(env.DB,
    `SELECT path, drive_id FROM gdrive_items WHERE is_folder = 1 AND path LIKE ? AND path NOT LIKE ? ORDER BY path DESC`,
    `${prefix}%`, `${prefix}%/%`)
  const old = weeks.slice(WEEKS_KEPT)
  if (old.length === 0) return 0
  const budget = new Budget()
  const token = await accessToken(env, budget)
  for (const w of old) {
    const res = await budget.fetch(`${API}/files/${w.drive_id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } })
    if (!res.ok && res.status !== 404) throw new DriveError(`Drive respondió ${res.status} al borrar ${w.path}`, res.status)
    await run(env.DB, `DELETE FROM gdrive_items WHERE path = ? OR path LIKE ?`, w.path, `${w.path}/%`)
  }
  return old.length
}

/** El enlace a la carpeta del respaldo en Drive, si ya existe. */
export async function rootFolderUrl(env: Env): Promise<string | null> {
  const row = await one<{ drive_id: string }>(env.DB, `SELECT drive_id FROM gdrive_items WHERE path = ?`, DRIVE_ROOT)
  return row ? `https://drive.google.com/drive/folders/${row.drive_id}` : null
}
