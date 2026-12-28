import { Hono } from 'hono'
import type { AppEnv } from '../lib/env'
import { all, one, run } from '../lib/db'
import { badRequest, notFound } from '../lib/errors'
import { requireOwner } from '../lib/auth'
import { get } from '../lib/storage'
import { exportFileSql, type ExportFile } from '../../shared/exportPaths'
import { UNLINKED } from '../lib/files'
import { readJson } from '../lib/http'

/**
 * «Descargar todo»: la base completa, de las dos sucursales, para que la dueña
 * se pueda llevar todo a Excel o a otro sistema sin perder nada.
 *
 * El plan gratuito de Cloudflare da ~10 ms de CPU por petición, así que aquí
 * no se arma ni un ZIP ni un Excel: el Worker sólo entrega los datos en páginas
 * chicas y las fotos de una en una, y la tableta lo arma. Eso es también lo que
 * deja reanudar una descarga cortada: cada página y cada foto es una petición
 * independiente que se puede repetir.
 *
 * Es la única ruta que cruza sucursales: la dueña de cualquiera de las dos
 * descarga el negocio entero. Sólo la dueña.
 */
const app = new Hono<AppEnv>()
app.use('*', requireOwner)

/** Tablas que se exportan, y las columnas que nunca salen (los NIP). */
export const EXPORT_TABLES: Record<string, { hidden?: string[] }> = {
  stores: {},
  users: { hidden: ['pin_hash', 'pin_salt'] },
  plans: {},
  surcharges: {},
  commission_rules: {},
  expense_categories: {},
  client_statuses: {},
  customers: {},
  customer_points: {},
  kiosk_sessions: {},
  session_events: {},
  session_favorites: {},
  session_selections: {},
  contracts: {},
  contract_items: {},
  contract_item_files: {},
  contract_adjustments: {},
  contract_comments: {},
  installments: {},
  payments: {},
  payment_files: {},
  credits: {},
  items: {},
  item_photos: {},
  expenses: {},
  files: {},
  audit_log: {},
}

const PAGE_MAX = 1000

app.get('/summary', async (c) => {
  const counts: Record<string, number> = {}
  for (const table of Object.keys(EXPORT_TABLES)) {
    counts[table] = (await one<{ n: number }>(c.env.DB, `SELECT COUNT(*) AS n FROM ${table}`))?.n ?? 0
  }
  const files = await one<{ n: number; bytes: number }>(c.env.DB, `SELECT COUNT(*) AS n, IFNULL(SUM(bytes), 0) AS bytes FROM files`)
  return c.json({ counts, files: files?.n ?? 0, bytes: files?.bytes ?? 0 })
})

/** Una página de una tabla, por rowid: `?after=<rowid>&limit=…`. */
app.get('/rows/:table', async (c) => {
  const table = c.req.param('table')
  const spec = EXPORT_TABLES[table]
  if (!spec) throw badRequest('Esa tabla no se exporta.')
  const after = Number(c.req.query('after') ?? 0) || 0
  const limit = Math.min(PAGE_MAX, Math.max(1, Number(c.req.query('limit') ?? 500) || 500))
  const rows = await all<Record<string, unknown>>(
    c.env.DB, `SELECT rowid AS _rowid, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`, after, limit)
  for (const row of rows) for (const col of spec.hidden ?? []) delete row[col]
  const last = rows[rows.length - 1]
  return c.json({ rows, next: rows.length === limit && last ? Number(last._rowid) : null })
})

/** Los archivos con lo que hace falta para nombrarlos (shared/exportPaths). */
app.get('/files', async (c) => {
  const after = c.req.query('after') ?? ''
  const limit = Math.min(PAGE_MAX, Math.max(1, Number(c.req.query('limit') ?? 500) || 500))
  const rows = await all<ExportFile>(c.env.DB, exportFileSql(`f.id > ? AND NOT (${UNLINKED})`, 'ORDER BY f.id LIMIT ?'), after, limit)
  const last = rows[rows.length - 1]
  return c.json({ files: rows, next: rows.length === limit && last ? last.id : null })
})

/**
 * Las fotos que la descarga no encontró en el almacenamiento: se marcan para
 * que la limpieza de residuos quite sus renglones (y no vuelvan a salir como
 * «fotos que faltan»).
 */
app.post('/missing', async (c) => {
  const body = await readJson<{ ids?: string[] }>(c)
  const ids = (body.ids ?? []).filter((id) => typeof id === 'string').slice(0, 500)
  for (const id of ids) {
    // Sólo si de verdad no está: nunca se marca una foto que sí existe.
    const file = await one<{ r2_key: string }>(c.env.DB, `SELECT r2_key FROM files WHERE id = ?`, id)
    if (file && !(await c.env.R2.head(file.r2_key))) {
      await run(c.env.DB, `UPDATE files SET archived_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'), archive_ref = 'missing' WHERE id = ?`, id)
    }
  }
  return c.json({ ok: true })
})

/** Una foto, de cualquiera de las dos sucursales. */
app.get('/file/:id', async (c) => {
  const file = await one<{ r2_key: string; mime: string }>(c.env.DB, `SELECT r2_key, mime FROM files WHERE id = ?`, c.req.param('id'))
  if (!file) throw notFound('No se encontró ese archivo.')
  const object = await get(c.env.R2, file.r2_key)
  if (!object) throw notFound('El archivo ya no está guardado.')
  return new Response(object.body, {
    headers: { 'Content-Type': object.contentType || file.mime, 'Content-Length': String(object.size), 'Cache-Control': 'private, no-store' },
  })
})

export default app
