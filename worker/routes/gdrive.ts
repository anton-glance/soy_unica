import { Hono, type Context } from 'hono'
import type { AppEnv } from '../lib/env'
import { one, run } from '../lib/db'
import { badRequest, conflict } from '../lib/errors'
import { requireOwner } from '../lib/auth'
import { auditStmt } from '../lib/audit'
import { DriveError, authUrl, beginWeek, checkState, completeConnection, disconnect, driveConfigured, makeState, putSheet, rootFolderUrl, runPhotoBatch } from '../lib/gdrive'

/**
 * Respaldo semanal en Google Drive. Todo es de la dueña.
 *
 * Se conecta una sola vez, desde cualquier tableta: el permiso de Google queda
 * guardado en el servidor y desde ese momento el respaldo corre para todo el
 * negocio, se abra la app en el dispositivo que sea.
 */
const app = new Hono<AppEnv>()
app.use('*', requireOwner)

const WEEK_MS = 7 * 86_400_000

function redirectUri(c: Context<AppEnv>): string {
  const base = c.env.PUBLIC_URL?.replace(/\/$/, '') ?? new URL(c.req.url).origin
  return `${base}/api/gdrive/callback`
}

app.get('/status', async (c) => {
  const row = await one<{
    email: string | null; refresh_token_enc: string | null; connected_at: string | null; last_photo_at: string | null
    last_sheets_at: string | null; last_error: string | null; last_error_at: string | null; connected_by_name: string | null
  }>(c.env.DB,
    `SELECT g.email, g.refresh_token_enc, g.connected_at, g.last_photo_at, g.last_sheets_at, g.last_error, g.last_error_at,
            u.name AS connected_by_name
       FROM gdrive_auth g LEFT JOIN users u ON u.id = g.connected_by WHERE g.id = 1`)
  const files = await one<{ pending: number; done: number }>(c.env.DB,
    `SELECT SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END) AS pending,
            SUM(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END) AS done FROM files`)
  const connected = Boolean(row?.refresh_token_enc)
  const lastSheets = row?.last_sheets_at ? Date.parse(row.last_sheets_at) : 0
  return c.json({
    configured: driveConfigured(c.env),
    redirect_uri: redirectUri(c),
    connected,
    email: row?.email ?? null,
    connected_at: connected ? row?.connected_at ?? null : null,
    connected_by: connected ? row?.connected_by_name ?? null : null,
    last_photo_at: row?.last_photo_at ?? null,
    last_sheets_at: row?.last_sheets_at ?? null,
    sheets_due: connected && Date.now() - lastSheets > WEEK_MS,
    photos_pending: files?.pending ?? 0,
    photos_done: files?.done ?? 0,
    // La última vez que algo llegó a Drive (hojas o fotos), y el enlace a la carpeta.
    last_sync_at: [row?.last_sheets_at, row?.last_photo_at].filter((x): x is string => Boolean(x)).sort().pop() ?? null,
    folder_url: connected ? await rootFolderUrl(c.env) : null,
    last_error: connected ? row?.last_error ?? null : null,
    last_error_at: connected ? row?.last_error_at ?? null : null,
  })
})

/** Manda a la pantalla de Google para dar el permiso. */
app.get('/connect', async (c) => {
  if (!driveConfigured(c.env)) throw conflict('Falta configurar la conexión con Google (docs/BACKUP.md).')
  const s = c.get('session')
  return c.redirect(authUrl(c.env, redirectUri(c), await makeState(c.env.JWT_SECRET, s.userId)))
})

/** Google regresa aquí con el código; se cambia por el permiso y se vuelve a Ajustes. */
app.get('/callback', async (c) => {
  const s = c.get('session')
  const back = (result: string) => c.redirect(`/ajustes?drive=${encodeURIComponent(result)}#respaldo`)
  if (c.req.query('error')) return back('cancelado')
  const code = c.req.query('code') ?? ''
  if (!code || !(await checkState(c.env.JWT_SECRET, c.req.query('state') ?? '', s.userId))) return back('error')
  try {
    const email = await completeConnection(c.env, code, redirectUri(c), s.userId)
    await auditStmt(c.env.DB, { session: s, entity: 'gdrive', entityId: 1, action: 'connect', after: { email } }).run()
    return back('ok')
  } catch (err) {
    return back(err instanceof DriveError ? err.message : 'error')
  }
})

app.post('/disconnect', async (c) => {
  const s = c.get('session')
  await disconnect(c.env)
  await auditStmt(c.env.DB, { session: s, entity: 'gdrive', entityId: 1, action: 'disconnect' }).run()
  return c.json({ ok: true })
})

/** Una tanda de fotos. «Respaldar ahora» la llama en bucle hasta que no quede ninguna. */
app.post('/run', async (c) => {
  return c.json(await runPhotoBatch(c.env))
})

const MIME: Record<string, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
}

/** Un Excel, CSV o el LEEME del respaldo semanal, armado en la tableta. */
app.post('/sheet', async (c) => {
  const path = c.req.query('path') ?? ''
  const week = c.req.query('week') ?? ''
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  if (!path || path.length > 300 || path.includes('..') || path.startsWith('/') || !MIME[ext] || path.startsWith('Fotos') || /^(MTY|CDMX)\/Fotos\//.test(path)) {
    throw badRequest('Esa ruta no es parte del respaldo.')
  }
  const bytes = await c.req.arrayBuffer()
  if (bytes.byteLength === 0 || bytes.byteLength > 90 * 1024 * 1024) throw badRequest('Archivo vacío o demasiado grande.')
  try {
    await putSheet(c.env, path, week, bytes, MIME[ext] as string)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'No se pudo subir a Drive.'
    await run(c.env.DB, `UPDATE gdrive_auth SET last_error = ?, last_error_at = ? WHERE id = 1`, message, new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'))
    throw conflict(message, 'drive_failed')
  }
  return c.json({ ok: true })
})

/**
 * Antes de subir las hojas: deja lista la carpeta de la semana (revisa la
 * papelera, muda las fotos a la semana nueva, acomoda el formato viejo y borra
 * las semanas de más).
 */
app.post('/begin', async (c) => {
  try {
    return c.json({ week: await beginWeek(c.env, c.req.query('week') ?? '') })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'No se pudo preparar el respaldo.'
    await run(c.env.DB, `UPDATE gdrive_auth SET last_error = ?, last_error_at = ? WHERE id = 1`, message, new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'))
    throw conflict(message, 'drive_failed')
  }
})

app.post('/sheets-done', async (c) => {
  await run(c.env.DB, `UPDATE gdrive_auth SET last_sheets_at = ?, last_error = NULL, last_error_at = NULL WHERE id = 1`,
    new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'))
  return c.json({ ok: true })
})

export default app
