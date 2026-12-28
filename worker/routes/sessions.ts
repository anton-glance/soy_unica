import { Hono } from 'hono'
import { readJson } from '../lib/http'
import type { AppEnv } from '../lib/env'
import { all, digitsOnly, one, run, stmt } from '../lib/db'
import { auditStmt } from '../lib/audit'
import { badRequest, conflict, notFound } from '../lib/errors'
import { issueFolio } from '../lib/folio'
import { nowIso, isDate, todayISO } from '../lib/dates'
import { sellOneStmt } from '../lib/lines'
import { parsePlan, type PlanInput } from '../lib/schedule'
import { replacePlanStmts } from '../lib/contractMoney'
import { readDiscount } from './contracts'
import { loadItem } from './items'
import { reapAbandoned } from '../lib/reaper'

const app = new Hono<AppEnv>()

export type Stage =
  | 'browsing' | 'fitting' | 'selected' | 'bride_data' | 'sheet_printed'
  | 'sheet_signed' | 'terms' | 'contract_printed' | 'signed' | 'payment' | 'closed'

/** Ver y probar se alternan libremente; de ahí en adelante el orden es fijo. */
const ALLOWED_FROM: Record<Stage, Stage[]> = {
  browsing: ['browsing', 'fitting'],
  fitting: ['browsing', 'fitting'],
  selected: ['browsing', 'fitting'],
  bride_data: ['selected', 'bride_data'],
  sheet_printed: ['bride_data', 'sheet_printed'],
  // Desde 'bride_data' sólo si las medidas se dejan para después.
  sheet_signed: ['bride_data', 'sheet_printed'],
  // Desde 'contract_printed' se puede volver a 'terms': es lo que hace
  // «Cambiar el plan», y entonces el contrato se vuelve a imprimir.
  terms: ['sheet_signed', 'terms', 'contract_printed'],
  contract_printed: ['terms', 'contract_printed'],
  signed: ['contract_printed'],
  payment: ['signed', 'payment'],
  closed: ['browsing', 'fitting', 'selected', 'bride_data', 'sheet_printed', 'sheet_signed', 'terms', 'contract_printed', 'signed', 'payment'],
}

export interface SessionRow {
  id: number
  store_id: string
  device_label: string
  opened_by: number
  stage: Stage
  customer_id: number | null
  contract_id: number | null
  closed_at: string | null
  outcome: string | null
}

async function loadSession(db: D1Database, store: string, id: number): Promise<SessionRow> {
  const row = await one<SessionRow>(db, `SELECT * FROM kiosk_sessions WHERE id = ? AND store_id = ?`, id, store)
  if (!row) throw notFound('Esa sesión no existe en esta sucursal.')
  return row
}

function assertOpen(s: SessionRow): void {
  if (s.closed_at) throw conflict('Esa sesión ya se cerró. Empieza una nueva.')
}

/** Cada transición deja renglón en `session_events` con su marca de tiempo. */
function advance(db: D1Database, s: SessionRow, to: Stage, detail?: string): D1PreparedStatement[] {
  if (!ALLOWED_FROM[to].includes(s.stage)) {
    throw conflict(`No se puede pasar de «${s.stage}» a «${to}».`)
  }
  return [
    stmt(db, `UPDATE kiosk_sessions SET stage = ? WHERE id = ?`, to, s.id),
    stmt(db, `INSERT INTO session_events (session_id, stage, detail) VALUES (?,?,?)`, s.id, to, detail ?? null),
  ]
}

async function contractOf(db: D1Database, s: SessionRow) {
  if (!s.contract_id) throw conflict('Todavía no se ha elegido un vestido en esta sesión.')
  const contract = await one<ContractRow>(db, `SELECT * FROM contracts WHERE id = ?`, s.contract_id)
  if (!contract) throw notFound('No se encontró el contrato de esta sesión.')
  return contract
}

interface ContractRow {
  id: number
  folio: string
  customer_id: number | null
  status: string
  list_total_cents: number
  discount_cents: number
  total_cents: number
  plan_id: number | null
  plan_name: string | null
  schedule_generated_on: string | null
}

// ────────────────────────────────────────────────────── abrir y leer ──
/**
 * Las sesiones abiertas de la sucursal, para que la vendedora vea de un vistazo
 * si quedó alguna de ayer. Barre las abandonadas antes de contar: lo que se
 * muestra son las que de verdad siguen vivas.
 */
app.get('/open', async (c) => {
  const s = c.get('session')
  const reaped = await reapAbandoned(c.env.DB, s.store)
  // El nombre de la novia, si ya se capturó: es lo que deja identificar una
  // sesión de otra en el aviso de «Nueva sesión» — el id solo no dice nada.
  const open = await all<{
    id: number; stage: Stage; device_label: string; opened_at: string; last_seen: string
    bride_name: string | null; bride_apellido: string | null
  }>(
    c.env.DB,
    `SELECT k.id, k.stage, k.device_label, k.opened_at,
            COALESCE(MAX(e.at), k.opened_at) AS last_seen,
            cu.name AS bride_name, cu.apellido AS bride_apellido
       FROM kiosk_sessions k
       LEFT JOIN session_events e ON e.session_id = k.id
       LEFT JOIN customers cu ON cu.id = k.customer_id
      WHERE k.store_id = ? AND k.closed_at IS NULL
      GROUP BY k.id
      ORDER BY last_seen DESC`,
    s.store,
  )
  return c.json({ open, count: open.length, reaped: reaped.length })
})

app.post('/', async (c) => {
  const s = c.get('session')
  // Abrir una sesión es el momento natural para barrer: es lo primero que pasa
  // cada mañana, que es justo cuando quedaron colgadas las de ayer.
  await reapAbandoned(c.env.DB, s.store)
  const body = await readJson<{ device_label?: string }>(c)
  const result = await run(
    c.env.DB,
    `INSERT INTO kiosk_sessions (store_id, device_label, opened_by, stage) VALUES (?,?,?,'browsing')`,
    s.store, String(body.device_label ?? '').slice(0, 60), s.userId,
  )
  const id = Number(result.meta.last_row_id)
  await run(c.env.DB, `INSERT INTO session_events (session_id, stage, detail) VALUES (?,?,?)`, id, 'browsing', 'sesión abierta')
  return c.json({ id }, 201)
})

app.get('/:id{[0-9]+}', async (c) => {
  const s = c.get('session')
  const row = await loadSession(c.env.DB, s.store, Number(c.req.param('id')))
  const favorites = await all<{ item_id: number }>(c.env.DB, `SELECT item_id FROM session_favorites WHERE session_id = ?`, row.id)
  const contract = row.contract_id
    ? await one<ContractRow>(c.env.DB, `SELECT * FROM contracts WHERE id = ?`, row.contract_id)
    : null
  const customer = row.customer_id
    ? await one(c.env.DB, `SELECT * FROM customers WHERE id = ?`, row.customer_id)
    : null
  const events = await all(c.env.DB, `SELECT stage, at, detail FROM session_events WHERE session_id = ? ORDER BY at, id`, row.id)
  const documents = contract
    ? await all<{ id: string; kind: string }>(c.env.DB, `SELECT id, kind FROM files WHERE contract_id = ?`, contract.id)
    : []
  return c.json({ session: row, favorites: favorites.map((f) => f.item_id), contract, customer, events, documents })
})

// ───────────────────────────────────────────── ver, probar, favoritos ──
/**
 * Abrir el detalle de un vestido o marcarlo como favorito lo pone en
 * `watching`, apartado por esta sesión. Si otra tableta ya lo tiene, no se le
 * quita: la novia lo ve, pero apagado.
 */
async function takeHold(db: D1Database, session: SessionRow, itemId: number, store: string): Promise<void> {
  const item = await loadItem(db, store, itemId)
  if (item.acquisition === 'pedido') return
  if (item.status === 'available' && item.held_by_session === null) {
    await run(db, `UPDATE items SET status = 'watching', held_by_session = ?, updated_at = ? WHERE id = ? AND status = 'available'`, session.id, nowIso(), itemId)
  }
}

app.post('/:id{[0-9]+}/view', async (c) => {
  const s = c.get('session')
  const row = await loadSession(c.env.DB, s.store, Number(c.req.param('id')))
  assertOpen(row)
  const body = await readJson<{ item_id?: number }>(c)
  await takeHold(c.env.DB, row, Number(body.item_id), s.store)
  await run(c.env.DB, `INSERT INTO session_events (session_id, stage, detail) VALUES (?,?,?)`, row.id, row.stage, `vio el artículo ${body.item_id}`)
  return c.json({ ok: true })
})

app.post('/:id{[0-9]+}/favorites', async (c) => {
  const s = c.get('session')
  const row = await loadSession(c.env.DB, s.store, Number(c.req.param('id')))
  assertOpen(row)
  const body = await readJson<{ item_id?: number; remove?: boolean }>(c)
  const itemId = Number(body.item_id)
  if (!itemId) throw badRequest('Falta el artículo.')

  if (body.remove) {
    await c.env.DB.batch([
      stmt(c.env.DB, `DELETE FROM session_favorites WHERE session_id = ? AND item_id = ?`, row.id, itemId),
      stmt(c.env.DB, `UPDATE items SET status = 'available', held_by_session = NULL, updated_at = ?
                      WHERE id = ? AND held_by_session = ? AND status = 'watching'`, nowIso(), itemId, row.id),
    ])
    return c.json({ favorite: false })
  }

  // Al carrito entra cualquier cosa del inventario: agotada, incompleta o que
  // otra tableta esté viendo. Lo que falte se avisa en pantalla; no se bloquea.
  await loadItem(c.env.DB, s.store, itemId)
  await run(c.env.DB, `INSERT OR IGNORE INTO session_favorites (session_id, item_id) VALUES (?,?)`, row.id, itemId)
  await takeHold(c.env.DB, row, itemId, s.store)
  return c.json({ favorite: true })
})

/**
 * El momento en que la tableta pasa de manos. Es un hecho de la sesión, no de
 * la pantalla: queda escrito que la vendedora
 * tomó la tableta y qué favoritos se fueron al probador.
 */
app.post('/:id{[0-9]+}/handover', async (c) => {
  const s = c.get('session')
  const row = await loadSession(c.env.DB, s.store, Number(c.req.param('id')))
  assertOpen(row)
  const favorites = await all<{ code: string }>(
    c.env.DB,
    `SELECT i.code FROM session_favorites f JOIN items i ON i.id = f.item_id
     WHERE f.session_id = ? ORDER BY f.added_at, f.item_id`,
    row.id,
  )
  const codes = favorites.map((f) => f.code)
  const detail = codes.length
    ? `la vendedora tomó la tableta · ${codes.length} al probador: ${codes.join(', ')}`
    : 'la vendedora tomó la tableta · sin favoritos'

  await c.env.DB.batch(advance(c.env.DB, row, 'fitting', detail))
  return c.json({ ok: true, favorites: codes })
})

// ───────────────────────────────────────────────────────── selección ──
/**
 * Elegir libera todos los demás apartados de la sesión y crea el contrato en
 * borrador con su folio. El folio se imprime en todas las hojas.
 */
app.post('/:id{[0-9]+}/select', async (c) => {
  const s = c.get('session')
  const row = await loadSession(c.env.DB, s.store, Number(c.req.param('id')))
  assertOpen(row)
  if (row.contract_id) throw conflict('Esta sesión ya tiene un vestido elegido.')
  const body = await readJson<{ item_id?: number; accessory_item_ids?: number[]; prices?: Record<string, number> }>(c)
  // Ya no se pide el NIP aquí: la sesión la lleva la vendedora desde que
  // entró con el suyo, y elegir es pasar el carrito a las medidas.

  const item = await loadItem(c.env.DB, s.store, Number(body.item_id))
  if (item.kind !== 'dress') throw badRequest('Hay que elegir un vestido, no un accesorio.')

  const accessoryIds = (body.accessory_item_ids ?? []).map(Number).filter(Boolean)
  const accessories = accessoryIds.length
    ? await all<{ id: number; code: string; name: string; price_cents: number }>(
        c.env.DB,
        `SELECT id, code, name, price_cents FROM items
         WHERE store_id = ? AND deleted_at IS NULL AND kind <> 'dress' AND id IN (${accessoryIds.map(() => '?').join(',')})`,
        s.store, ...accessoryIds)
    : []

  // Cualquier artículo se puede vender aunque le falten datos. Si no tiene
  // precio en el inventario vale el que se escribió en el carrito; si tampoco,
  // cero (y se puede corregir después en la ficha de la clienta).
  const priceOf = (i: { id: number; name: string; price_cents: number }): number => {
    if (i.price_cents > 0) return i.price_cents
    const typed = Math.trunc(Number(body.prices?.[String(i.id)] ?? 0))
    if (!Number.isFinite(typed) || typed < 0) throw badRequest(`El precio de «${i.name}» no es válido.`)
    return typed
  }
  const total = [item, ...accessories].reduce((sum, i) => sum + priceOf(i), 0)

  const folio = await issueFolio(c.env.DB, s.store)
  const result = await run(
    c.env.DB,
    `INSERT INTO contracts (store_id, folio, seller_id, session_id, status, list_total_cents, total_cents)
     VALUES (?,?,?,?, 'draft', ?, ?)`,
    s.store, folio, s.userId, row.id, total, total,
  )
  const contractId = Number(result.meta.last_row_id)

  await c.env.DB.batch([
    // Suelta todos los demás apartados de esta sesión.
    stmt(c.env.DB, `UPDATE items SET status = 'available', held_by_session = NULL, updated_at = ?
                    WHERE held_by_session = ? AND id <> ? AND status = 'watching'`, nowIso(), row.id, item.id),
    stmt(c.env.DB, `UPDATE items SET status = CASE WHEN acquisition = 'pedido' THEN status ELSE 'watching' END,
                    held_by_session = CASE WHEN acquisition = 'pedido' THEN NULL ELSE IFNULL(held_by_session, ?) END, updated_at = ?
                    WHERE id = ?`, row.id, nowIso(), item.id),
    stmt(c.env.DB, `UPDATE kiosk_sessions SET contract_id = ? WHERE id = ?`, contractId, row.id),
    stmt(c.env.DB, `INSERT INTO contract_items (contract_id, item_id, description, price_cents, line_kind, sort)
                    VALUES (?,?,?,?, 'dress', 0)`, contractId, item.id, `${item.name} (${item.code})`, priceOf(item)),
    // Los accesorios se eligen en la misma pantalla que el vestido, así que
    // entran al contrato desde ya y no hasta el plan de pago.
    ...accessories.map((a, i) =>
      stmt(c.env.DB, `INSERT INTO contract_items (contract_id, item_id, description, price_cents, line_kind, sort)
                      VALUES (?,?,?,?, 'accessory', ?)`, contractId, a.id, `${a.name} (${a.code})`, priceOf(a), i + 1)),
    // El mismo hecho, en el renglón de la sesión: un contrato anulado sigue
    // existiendo, pero lo que la vendedora escogió es del historial de la
    // clienta y no puede depender de qué le pase después al contrato.
    stmt(c.env.DB, `INSERT OR REPLACE INTO session_selections (session_id, item_id, line_kind) VALUES (?,?,'dress')`, row.id, item.id),
    ...accessories.map((a) =>
      stmt(c.env.DB, `INSERT OR REPLACE INTO session_selections (session_id, item_id, line_kind) VALUES (?,?,'accessory')`, row.id, a.id)),
    ...advance(c.env.DB, row, 'selected',
      `vestido ${item.code}${accessories.length ? ` · accesorios: ${accessories.map((a) => a.code).join(', ')}` : ' · sin accesorios'} · folio ${folio}`),
    auditStmt(c.env.DB, { session: s, entity: 'contract', entityId: contractId, action: 'draft', after: { folio, item: item.code } }),
  ])
  return c.json({ contract_id: contractId, folio })
})

// ────────────────────────────────────────────────── datos de la novia ──
app.post('/:id{[0-9]+}/bride', async (c) => {
  const s = c.get('session')
  const row = await loadSession(c.env.DB, s.store, Number(c.req.param('id')))
  assertOpen(row)
  const contract = await contractOf(c.env.DB, row)
  const body = await readJson<{ name?: string; apellido?: string; phone?: string; wedding_date?: string | null; color?: string }>(c)

  const name = String(body.name ?? '').trim()
  const apellido = String(body.apellido ?? '').trim()
  const phone = String(body.phone ?? '').trim()
  if (!name) throw badRequest('Falta el nombre de la novia.')
  if (!apellido) throw badRequest('Falta el apellido.')
  if (digitsOnly(phone).length < 10) throw badRequest('El teléfono debe traer 10 dígitos.')
  const wedding = body.wedding_date ? String(body.wedding_date) : null
  if (wedding && !isDate(wedding)) throw badRequest('La fecha del evento no es válida.')
  // Una boda no ocurre en el pasado: casi siempre es un año mal tecleado.
  if (wedding && wedding < todayISO()) throw badRequest('La fecha del evento no puede ser anterior a hoy.')

  let customerId = row.customer_id
  if (customerId) {
    await run(
      c.env.DB,
      `UPDATE customers SET name=?, apellido=?, phone=?, phone_digits=?, wedding_date=?, updated_at=? WHERE id=? AND store_id=?`,
      name, apellido, phone, digitsOnly(phone), wedding, nowIso(), customerId, s.store,
    )
  } else {
    const created = await run(
      c.env.DB,
      `INSERT INTO customers (store_id, name, apellido, phone, phone_digits, wedding_date) VALUES (?,?,?,?,?,?)`,
      s.store, name, apellido, phone, digitsOnly(phone), wedding,
    )
    customerId = Number(created.meta.last_row_id)
  }

  await c.env.DB.batch([
    stmt(c.env.DB, `UPDATE kiosk_sessions SET customer_id = ? WHERE id = ?`, customerId, row.id),
    stmt(c.env.DB, `UPDATE contracts SET customer_id = ?, updated_at = ? WHERE id = ?`, customerId, nowIso(), contract.id),
    ...(body.color ? [stmt(c.env.DB, `UPDATE items SET color = ?, updated_at = ? WHERE id = (SELECT item_id FROM contract_items WHERE contract_id = ? AND line_kind = 'dress')`, body.color, nowIso(), contract.id)] : []),
    ...advance(c.env.DB, row, 'bride_data', name),
  ])
  return c.json({ customer_id: customerId })
})

// ──────────────────────────────────────── hoja de medidas y contrato ──
app.post('/:id{[0-9]+}/sheet-printed', async (c) => {
  const s = c.get('session')
  const row = await loadSession(c.env.DB, s.store, Number(c.req.param('id')))
  assertOpen(row)
  const contract = await contractOf(c.env.DB, row)
  await c.env.DB.batch([
    stmt(c.env.DB, `UPDATE contracts SET printed_at = ?, updated_at = ? WHERE id = ?`, nowIso(), nowIso(), contract.id),
    ...advance(c.env.DB, row, 'sheet_printed', '2 copias'),
  ])
  return c.json({ ok: true })
})

/**
 * Las medidas nunca se capturan: la evidencia es la foto de la hoja firmada.
 * No existe ni un solo campo numérico de medidas en el sistema.
 *
 * Con `deferred` se dejan para después: la venta sigue y la hoja se sube luego
 * desde la ficha de la clienta.
 */
app.post('/:id{[0-9]+}/sheet-signed', async (c) => {
  const s = c.get('session')
  const row = await loadSession(c.env.DB, s.store, Number(c.req.param('id')))
  assertOpen(row)
  const contract = await contractOf(c.env.DB, row)
  const { deferred } = await readJson<{ deferred?: boolean }>(c)
  const photo = await one<{ id: string }>(
    c.env.DB, `SELECT id FROM files WHERE contract_id = ? AND kind = 'measurement_sheet' LIMIT 1`, contract.id,
  )
  if (!photo && deferred !== true) {
    throw conflict('Falta la foto de la hoja de medidas firmada. Tómala antes de seguir, o deja las medidas para después.')
  }
  await c.env.DB.batch(advance(c.env.DB, row, 'sheet_signed', photo ? photo.id : 'medidas pendientes'))
  return c.json({ ok: true })
})

// ──────────────────────────────────────────────── planes y contrato ──
/**
 * El plan de pago de esta clienta, armado a mano: cada pago con su monto (en
 * pesos o en porcentaje) y su fecha. Las fechas se escriben aquí y son las que
 * salen impresas en el contrato que se lleva; no se vuelven a calcular al
 * firmar. Se puede volver a este paso mientras no se firme.
 */
app.post('/:id{[0-9]+}/terms', async (c) => {
  const s = c.get('session')
  const row = await loadSession(c.env.DB, s.store, Number(c.req.param('id')))
  assertOpen(row)
  const contract = await contractOf(c.env.DB, row)
  const body = await readJson<PlanInput>(c)
  const discount = readDiscount(body.discount_cents, contract)
  const total = contract.total_cents + contract.discount_cents - discount
  const { schedule, name } = parsePlan(body.rows, total)
  const generatedOn = todayISO()
  await c.env.DB.batch([
    ...replacePlanStmts(c.env.DB, contract.id, schedule),
    stmt(c.env.DB, `UPDATE contracts SET plan_id = NULL, plan_name = ?, discount_cents = ?, total_cents = ?, schedule_generated_on = ?, updated_at = ?
                    WHERE id = ?`, name, discount, total, generatedOn, nowIso(), contract.id),
    ...advance(c.env.DB, row, 'terms', name),
    auditStmt(c.env.DB, { session: s, entity: 'contract', entityId: contract.id, action: 'terms', after: { schedule, discount_cents: discount, total_cents: total } }),
  ])
  return c.json({ plan: name, total_cents: total, schedule, schedule_generated_on: generatedOn })
})

app.post('/:id{[0-9]+}/contract-printed', async (c) => {
  const s = c.get('session')
  const row = await loadSession(c.env.DB, s.store, Number(c.req.param('id')))
  assertOpen(row)
  await contractOf(c.env.DB, row)
  await c.env.DB.batch(advance(c.env.DB, row, 'contract_printed', 'reverso de las mismas 2 hojas'))
  return c.json({ ok: true })
})

/**
 * Firmar: el contrato sale de borrador con la foto del contrato firmado. (La de
 * las medidas se pidió en su paso, o se dejó para después a propósito.) El plan
 * no se vuelve a generar: es el que salió impreso.
 */
app.post('/:id{[0-9]+}/sign', async (c) => {
  const s = c.get('session')
  const row = await loadSession(c.env.DB, s.store, Number(c.req.param('id')))
  assertOpen(row)
  const contract = await contractOf(c.env.DB, row)

  const photo = await one<{ id: string }>(c.env.DB, `SELECT id FROM files WHERE contract_id = ? AND kind = 'contract' LIMIT 1`, contract.id)
  if (!photo) throw conflict('Falta la foto del contrato firmado. Tómala antes de activar el contrato.')

  const schedule = await all<{ seq: number; due_type: string; due_date: string | null; amount_cents: number }>(
    c.env.DB, `SELECT seq, due_type, due_date, amount_cents FROM installments WHERE contract_id = ? ORDER BY seq`, contract.id,
  )
  const planned = schedule.reduce((sum, r) => sum + r.amount_cents, 0)
  if (!contract.plan_name || planned !== contract.total_cents) throw conflict('Falta armar el plan de pago.')

  // Vender descuenta uno de cada cosa del inventario, haya o no haya: la
  // cantidad puede quedar en negativo y se corrige a mano. Va antes de activar
  // el contrato y sólo si sigue en borrador: un doble toque no descuenta dos veces.
  const sold = await all<{ item_id: number }>(
    c.env.DB, `SELECT item_id FROM contract_items WHERE contract_id = ? AND item_id IS NOT NULL`, contract.id)
  const now = nowIso()
  const statements: D1PreparedStatement[] = [
    ...sold.map((l) => sellOneStmt(c.env.DB, l.item_id, now, contract.id)),
    // Lo que esta sesión estaba viendo vuelve a verse disponible.
    stmt(c.env.DB, `UPDATE items SET status = 'available', held_by_session = NULL WHERE held_by_session = ? AND status = 'watching'`, row.id),
    stmt(c.env.DB, `UPDATE contracts SET status = 'active', signed_at = ?, signed_total_cents = total_cents, updated_at = ? WHERE id = ? AND status = 'draft'`,
      now, now, contract.id),
    ...advance(c.env.DB, row, 'signed', contract.folio),
    auditStmt(c.env.DB, { session: s, entity: 'contract', entityId: contract.id, action: 'active', before: { status: 'draft' }, after: { status: 'active', folio: contract.folio } }),
    /*
     * Firmar es lo que cierra la sesión, no un paso más de por medio. Antes
     * se quedaba abierta para siempre: la siguiente vendedora que intentaba
     * abrir una sesión nueva en la sucursal se topaba con «ya hay una sesión
     * abierta» por una que ya había terminado en venta hace rato. Se cierra
     * aquí mismo, en el mismo lote que activa el contrato — nunca queda un
     * instante en que el contrato ya esté activo y la sesión siga contando
     * como abierta.
     */
    stmt(c.env.DB,
      `UPDATE kiosk_sessions SET stage = 'closed', closed_at_stage = 'signed', closed_at = ?, outcome = 'won', reason = ? WHERE id = ?`,
      now, 'Contrato firmado y activado', row.id),
    stmt(c.env.DB, `INSERT INTO session_events (session_id, stage, detail) VALUES (?, 'closed', ?)`, row.id, `won: contrato firmado · folio ${contract.folio}`),
    auditStmt(c.env.DB, { session: s, entity: 'kiosk_session', entityId: row.id, action: 'close', after: { outcome: 'won', reason: 'Contrato firmado y activado' } }),
  ]

  await c.env.DB.batch(statements)
  return c.json({ folio: contract.folio, status: 'active', schedule })
})

// ────────────────────────────────────────────────────────────── cierre ──
const LOST_REASONS = ['precio', 'no le gustaron los modelos', 'quiere pensarlo', 'va a comparar', 'no hay su talla', 'otro']

app.post('/:id{[0-9]+}/close', async (c) => {
  const s = c.get('session')
  const row = await loadSession(c.env.DB, s.store, Number(c.req.param('id')))
  assertOpen(row)
  const body = await readJson<{
    outcome?: string; reason?: string; note?: string; sheets_disposed?: boolean
    name?: string; apellido?: string; phone?: string
  }>(c)

  const contract = row.contract_id
    ? await one<ContractRow>(c.env.DB, `SELECT * FROM contracts WHERE id = ?`, row.contract_id)
    : null
  const printedSheet = await one<{ n: number }>(
    c.env.DB, `SELECT COUNT(*) AS n FROM session_events WHERE session_id = ? AND stage = 'sheet_printed'`, row.id,
  )
  const contractSigned = contract !== null && contract.status !== 'draft' && contract.status !== 'void'

  // Cerrar no pide nada: el NIP sólo se marca en la entrada. El resultado y el motivo ya no se preguntan: una
  // sesión que llega aquí sin contrato firmado se cuenta como «no se vendió»,
  // sin motivo. Si el cliente (o un script) los manda, se respetan y validan.
  const outcome = body.outcome === undefined ? (contractSigned ? 'won' : 'lost') : body.outcome
  if (outcome !== 'won' && outcome !== 'lost') throw badRequest('El resultado debe ser «won» o «lost».')
  const reason = String(body.reason ?? '').trim() || null
  if (outcome === 'lost' && reason !== null && !LOST_REASONS.includes(reason)) throw badRequest('Ese motivo no está en la lista.')

  // Si se imprimieron hojas y no se firmó contrato, hay que destruirlas.
  const needsDisposal = (printedSheet?.n ?? 0) > 0 && !contractSigned
  if (needsDisposal && body.sheets_disposed !== true) {
    throw conflict('Confirma que destruiste las hojas de medidas firmadas de esta sesión.', 'sheets_not_disposed')
  }

  // Sólo desde el kiosco puede llegar hasta aquí sin cliente todavía: si trae
  // nombre y teléfono, se crea ahora — es la única oportunidad, porque
  // «Datos de la novia» nunca se alcanzó.
  let customerId = row.customer_id
  const name = String(body.name ?? '').trim()
  const phone = String(body.phone ?? '').trim()
  if (!customerId && name && digitsOnly(phone).length >= 10) {
    const created = await run(
      c.env.DB,
      `INSERT INTO customers (store_id, name, apellido, phone, phone_digits) VALUES (?,?,?,?,?)`,
      s.store, name, String(body.apellido ?? '').trim(), phone, digitsOnly(phone),
    )
    customerId = Number(created.meta.last_row_id)
  }

  const now = nowIso()
  const statements: D1PreparedStatement[] = [
    // `closed_at_stage` guarda hasta dónde llegó: 'stage' se sobreescribe con
    // 'closed' y sin esto no se distingue la que se fue viendo el catálogo de
    // la que se fue después de dar sus datos.
    stmt(c.env.DB,
      `UPDATE kiosk_sessions SET stage = 'closed', closed_at_stage = ?, closed_at = ?, outcome = ?, reason = ?, note = ?, sheets_disposed = ?, customer_id = ? WHERE id = ?`,
      row.stage, now, outcome, reason, String(body.note ?? '').trim() || null, needsDisposal ? 1 : null, customerId, row.id),
    stmt(c.env.DB, `INSERT INTO session_events (session_id, stage, detail) VALUES (?, 'closed', ?)`, row.id, `${outcome}${reason ? `: ${reason}` : ''} · murió en «${row.stage}»`),
    // Se sueltan los apartados, que son estado vivo del inventario. Los
    // favoritos NO se borran: son la señal de demanda de la semana y el único
    // registro de qué vino a buscar una clienta que no compró.
    stmt(c.env.DB, `UPDATE items SET status = 'available', held_by_session = NULL, updated_at = ?
                    WHERE held_by_session = ? AND status = 'watching'`, now, row.id),
    auditStmt(c.env.DB, { session: s, entity: 'kiosk_session', entityId: row.id, action: 'close', after: { outcome, reason } }),
  ]

  if (contract && contract.status === 'draft') {
    // El folio jamás se reutiliza. Se conserva el nombre y el teléfono de la
    // novia en el registro cancelado; de las sesiones que nunca llegaron a
    // capturar datos no queda nada que conservar.
    const dead = contract.customer_id ? 'cancelled' : 'void'
    statements.push(
      stmt(c.env.DB, `UPDATE contracts SET status = ?, closed_at = ?, updated_at = ? WHERE id = ?`, dead, now, now, contract.id),
      auditStmt(c.env.DB, { session: s, entity: 'contract', entityId: contract.id, action: dead, before: { status: 'draft' }, after: { status: dead, folio: contract.folio } }),
    )
  }

  await c.env.DB.batch(statements)
  return c.json({ ok: true, outcome, sheets_disposed: needsDisposal })
})

export default app
