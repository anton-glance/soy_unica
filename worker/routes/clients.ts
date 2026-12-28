import { Hono } from 'hono'
import type { AppEnv } from '../lib/env'
import { all, digitsOnly, one, run, stmt } from '../lib/db'
import { badRequest, conflict, notFound } from '../lib/errors'
import { isDate, nowIso, todayISO } from '../lib/dates'
import { readJson } from '../lib/http'
import { requireOwner } from '../lib/auth'
import { auditStmt } from '../lib/audit'
import { issueFolio } from '../lib/folio'
import { csvResponse, toCsv } from '../lib/csv'
import { contractDetail, type ContractFull } from './contracts'

const app = new Hono<AppEnv>()

/**
 * Cada `customers` row nace de una sola sesión (`POST /sessions/:id/bride`),
 * así que hoy es 1∶1 con la sesión que la capturó y 0∶1 con el contrato que
 * esa misma sesión haya abierto — una clienta no tiene todavía varias visitas
 * fusionadas en un solo renglón (eso queda para más adelante, ver
 * docs/NEXT.md). Por eso este LEFT JOIN no duplica renglones.
 */
interface ClientRow {
  customer_id: number
  name: string
  apellido: string
  phone: string
  registrada: string
  wedding_date: string | null
  /** La etiqueta que se le puso a mano; no afecta nada más. */
  status_id: number | null
  status_name: string | null
  session_id: number | null
  session_stage: string | null
  closed_at_stage: string | null
  outcome: string | null
  closed_at: string | null
  folio: string | null
  contract_status: string | null
  /** Nula en un borrador = se está armando en la ficha, sin sesión de venta. */
  contract_session_id: number | null
  total_cents: number | null
  paid_cents: number
}

const LIST = `SELECT cu.id AS customer_id, cu.name, cu.apellido, cu.phone, cu.created_at AS registrada, cu.wedding_date,
            cu.status_id, st.name AS status_name,
            k.id AS session_id, k.stage AS session_stage, k.closed_at_stage, k.outcome, k.closed_at,
            c.folio, c.status AS contract_status, c.session_id AS contract_session_id, c.total_cents,
            IFNULL((SELECT SUM(p.amount_cents) FROM payments p WHERE p.contract_id = c.id AND p.voided_at IS NULL), 0) AS paid_cents
       FROM customers cu
       LEFT JOIN client_statuses st ON st.id = cu.status_id
       LEFT JOIN kiosk_sessions k ON k.customer_id = cu.id
       LEFT JOIN contracts c ON c.customer_id = cu.id AND c.status <> 'void' AND c.deleted_at IS NULL
      WHERE cu.store_id = ? AND cu.deleted_at IS NULL`

const withBalance = (r: ClientRow) => ({ ...r, total_cents: r.total_cents ?? 0, balance_cents: (r.total_cents ?? 0) - r.paid_cents })

app.get('/', async (c) => {
  const s = c.get('session')
  const q = (c.req.query('q') ?? '').trim()
  const filtering = q.length >= 2
  const like = `%${q}%`
  const digits = digitsOnly(q)

  // Con un filtro de columna puesto la pantalla pide `all=1`: la lista normal
  // viene cortada y una clienta de hace un año también tiene que salir.
  const limit = c.req.query('all') === '1' ? 10_000 : filtering ? 60 : 300
  const where = filtering ? `AND (cu.name LIKE ? OR cu.apellido LIKE ? OR c.folio LIKE ? OR (? <> '' AND cu.phone_digits LIKE ?))` : ''
  const args = filtering ? [like, like, like, digits, `%${digits}%`] : []
  const rows = await all<ClientRow>(
    c.env.DB, `${LIST} ${where} ORDER BY cu.created_at DESC LIMIT ${limit}`, s.store, ...args)
  return c.json({ results: rows.map(withBalance), statuses: await statusesOf(c.env.DB, s.store) })
})

/**
 * Una clienta nueva sin pasar por la sesión de venta: queda registrada con su
 * contrato en borrador, vacío, listo para llenarse en su ficha.
 */
app.post('/', async (c) => {
  const s = c.get('session')
  const body = await readJson<{ name?: string; apellido?: string; phone?: string; wedding_date?: string | null }>(c)
  const name = String(body.name ?? '').trim()
  const apellido = String(body.apellido ?? '').trim()
  const phone = String(body.phone ?? '').trim()
  const wedding = body.wedding_date || null
  if (!name) throw badRequest('Falta el nombre.')
  if (digitsOnly(phone).length < 10) throw badRequest('El teléfono debe traer 10 dígitos.')
  if (wedding && !isDate(wedding)) throw badRequest('La fecha de boda no es válida.')
  if (wedding && wedding < todayISO()) throw badRequest('La fecha de boda no puede ser anterior a hoy.')

  const folio = await issueFolio(c.env.DB, s.store)
  // Las dos escrituras van juntas: nunca queda una clienta sin su contrato.
  const [created] = await c.env.DB.batch<{ id: number }>([
    stmt(c.env.DB, `INSERT INTO customers (store_id, name, apellido, phone, phone_digits, wedding_date) VALUES (?,?,?,?,?,?) RETURNING id`,
      s.store, name, apellido, phone, digitsOnly(phone), wedding),
    stmt(c.env.DB, `INSERT INTO contracts (store_id, folio, seller_id, customer_id, status) VALUES (?,?,?, last_insert_rowid(), 'draft')`,
      s.store, folio, s.userId),
    auditStmt(c.env.DB, { session: s, entity: 'contract', entityId: folio, action: 'draft', after: { folio, client: name } }),
  ])
  return c.json({ customer_id: created?.results[0]?.id, folio }, 201)
})

/** El mismo renglón que arriba, todo, sin el límite de 300 ni el buscador. */
app.get('/export', async (c) => {
  const s = c.get('session')
  const rows = await all<ClientRow>(c.env.DB, `${LIST} ORDER BY cu.created_at DESC`, s.store)
  const columns = [
    'customer_id', 'name', 'apellido', 'phone', 'registrada', 'wedding_date', 'status_name',
    'folio', 'contract_status', 'session_stage', 'closed_at_stage', 'outcome', 'total_cents', 'paid_cents', 'balance_cents',
  ]
  return csvResponse('clientes.csv', toCsv(columns, rows.map(withBalance)))
})

// ────────────────────────────────────────────── estados puestos a mano ──
/**
 * Son sólo una etiqueta: ponerla, cambiarla o quitarla no mueve dinero,
 * existencias, contratos ni reportes. La dueña arma la lista (hasta 10 por
 * sucursal); ella y las vendedoras la asignan.
 */
export const MAX_STATUSES = 10

export interface ClientStatus { id: number; name: string; sort: number; clients: number }

export function statusesOf(db: D1Database, store: string): Promise<ClientStatus[]> {
  return all<ClientStatus>(
    db,
    `SELECT s.id, s.name, s.sort,
            (SELECT COUNT(*) FROM customers cu WHERE cu.status_id = s.id AND cu.deleted_at IS NULL) AS clients
       FROM client_statuses s WHERE s.store_id = ? ORDER BY s.sort, s.id`, store)
}

async function statusName(db: D1Database, store: string, raw: unknown, exceptId = 0): Promise<string> {
  const name = String(raw ?? '').trim().replace(/\s+/g, ' ').slice(0, 40)
  if (!name) throw badRequest('Escribe el nombre del estado.')
  const same = (await statusesOf(db, store)).some((x) => x.id !== exceptId && x.name.toLocaleLowerCase('es') === name.toLocaleLowerCase('es'))
  if (same) throw conflict(`Ya existe el estado «${name}».`)
  return name
}

app.get('/statuses', async (c) => c.json({ statuses: await statusesOf(c.env.DB, c.get('session').store), max: MAX_STATUSES }))

app.post('/statuses', requireOwner, async (c) => {
  const s = c.get('session')
  const name = await statusName(c.env.DB, s.store, (await readJson<{ name?: string }>(c)).name)
  // El tope se cuida en la misma escritura: dos toques seguidos no lo brincan.
  const created = await one<{ id: number }>(
    c.env.DB,
    `INSERT INTO client_statuses (store_id, name, sort)
     SELECT ?1, ?2, IFNULL(MAX(sort), 0) + 1 FROM client_statuses WHERE store_id = ?1 HAVING COUNT(*) < ${MAX_STATUSES} RETURNING id`,
    s.store, name)
  if (!created) throw conflict(`Ya hay ${MAX_STATUSES} estados, que es el máximo. Quita o renombra alguno.`, 'too_many_statuses')
  return c.json({ id: created.id, statuses: await statusesOf(c.env.DB, s.store) }, 201)
})

app.patch('/statuses/:sid{[0-9]+}', requireOwner, async (c) => {
  const s = c.get('session')
  const sid = Number(c.req.param('sid'))
  const name = await statusName(c.env.DB, s.store, (await readJson<{ name?: string }>(c)).name, sid)
  const done = await run(c.env.DB, `UPDATE client_statuses SET name = ? WHERE id = ? AND store_id = ?`, name, sid, s.store)
  if (done.meta.changes === 0) throw notFound('Ese estado ya no existe.')
  return c.json({ statuses: await statusesOf(c.env.DB, s.store) })
})

/** Quien lo tenía queda sin estado (ON DELETE SET NULL). Nada más cambia. */
app.delete('/statuses/:sid{[0-9]+}', requireOwner, async (c) => {
  const s = c.get('session')
  const done = await run(c.env.DB, `DELETE FROM client_statuses WHERE id = ? AND store_id = ?`, Number(c.req.param('sid')), s.store)
  if (done.meta.changes === 0) throw notFound('Ese estado ya no existe.')
  return c.json({ statuses: await statusesOf(c.env.DB, s.store) })
})

interface CustomerRow { id: number; name: string; apellido: string; phone: string; wedding_date: string | null; status_id: number | null; created_at: string }

async function loadCustomer(db: D1Database, store: string, id: number): Promise<CustomerRow> {
  const customer = await one<CustomerRow>(
    db, `SELECT id, name, apellido, phone, wedding_date, status_id, created_at FROM customers WHERE id = ? AND store_id = ? AND deleted_at IS NULL`, id, store)
  if (!customer) throw notFound('No se encontró esa clienta en esta sucursal.')
  return customer
}

app.post('/:id{[0-9]+}/status', async (c) => {
  const s = c.get('session')
  const customer = await loadCustomer(c.env.DB, s.store, Number(c.req.param('id')))
  const { status_id } = await readJson<{ status_id?: number | null }>(c)
  const status = status_id
    ? await one<{ id: number; name: string }>(c.env.DB, `SELECT id, name FROM client_statuses WHERE id = ? AND store_id = ?`, Number(status_id), s.store)
    : null
  if (status_id && !status) throw notFound('Ese estado ya no existe.')
  if ((status?.id ?? null) !== customer.status_id) {
    await c.env.DB.batch([
      stmt(c.env.DB, `UPDATE customers SET status_id = ?, updated_at = ? WHERE id = ?`, status?.id ?? null, nowIso(), customer.id),
      auditStmt(c.env.DB, { session: s, entity: 'customer', entityId: customer.id, action: 'status', after: { status: status?.name ?? null } }),
    ])
  }
  return c.json({ status_id: status?.id ?? null })
})

/** Los datos de la clienta se corrigen cuando haga falta; queda en el historial. */
app.post('/:id{[0-9]+}/edit', async (c) => {
  const s = c.get('session')
  const customer = await loadCustomer(c.env.DB, s.store, Number(c.req.param('id')))
  const body = await readJson<{ name?: string; apellido?: string; phone?: string; wedding_date?: string | null }>(c)
  const next = {
    name: String(body.name ?? customer.name).trim(),
    apellido: String(body.apellido ?? customer.apellido).trim(),
    phone: String(body.phone ?? customer.phone).trim(),
    wedding_date: body.wedding_date === undefined ? customer.wedding_date : body.wedding_date || null,
  }
  if (!next.name) throw badRequest('Falta el nombre.')
  if (next.phone !== customer.phone && digitsOnly(next.phone).length < 10) throw badRequest('El teléfono debe traer 10 dígitos.')
  if (next.wedding_date && !isDate(next.wedding_date)) throw badRequest('La fecha del evento no es válida.')

  const LABEL = { name: 'nombre', apellido: 'apellido', phone: 'teléfono', wedding_date: 'fecha de boda' }
  const changed = (Object.keys(LABEL) as (keyof typeof LABEL)[]).filter((k) => next[k] !== customer[k])
  if (changed.length > 0) {
    await c.env.DB.batch([
      stmt(c.env.DB, `UPDATE customers SET name = ?, apellido = ?, phone = ?, phone_digits = ?, wedding_date = ?, updated_at = ? WHERE id = ?`,
        next.name, next.apellido, next.phone, digitsOnly(next.phone), next.wedding_date, nowIso(), customer.id),
      auditStmt(c.env.DB, { session: s, entity: 'customer', entityId: customer.id, action: 'update', before: customer,
        after: { ...next, changes: changed.map((k) => LABEL[k]).join(', ') } }),
    ])
  }
  return c.json({ customer: await loadCustomer(c.env.DB, s.store, customer.id) })
})

/**
 * La ficha de una clienta: su sesión (con favoritos y por qué terminó como
 * terminó) y, si la hubo, su compra. Reusa `contractDetail` de contracts.ts:
 * es exactamente lo que la ficha de un contrato ya muestra.
 */
app.get('/:id{[0-9]+}', async (c) => {
  const s = c.get('session')
  const id = Number(c.req.param('id'))
  const customer = await loadCustomer(c.env.DB, s.store, id)

  const session = await one<{
    id: number; stage: string; opened_at: string; closed_at: string | null; closed_at_stage: string | null
    outcome: string | null; reason: string | null; note: string | null; contract_id: number | null
  }>(c.env.DB, `SELECT id, stage, opened_at, closed_at, closed_at_stage, outcome, reason, note, contract_id FROM kiosk_sessions WHERE customer_id = ? AND store_id = ?`, id, s.store)

  const favorites = session
    ? (await all<{ item_id: number }>(c.env.DB, `SELECT item_id FROM session_favorites WHERE session_id = ?`, session.id)).map((f) => f.item_id)
    : []
  const favoriteItems = favorites.length
    ? await all<{ id: number; code: string; name: string; kind: string; price_cents: number }>(
        c.env.DB,
        `SELECT id, code, name, kind, price_cents FROM items WHERE id IN (${favorites.map(() => '?').join(',')})`,
        ...favorites,
      )
    : []

  const contractRow = session?.contract_id
    ? await one<ContractFull>(c.env.DB, `SELECT * FROM contracts WHERE id = ?`, session.contract_id)
    : null
  const contract = contractRow && contractRow.status !== 'void' ? await contractDetail(c.env.DB, s.store, contractRow) : null

  return c.json({ customer, session, favorite_items: favoriteItems, contract, statuses: await statusesOf(c.env.DB, s.store) })
})

/**
 * Quitar a una clienta. No se borra nada: ella, sus contratos y sus pagos dejan
 * de verse y de contar (los pagos además quedan cancelados, que es lo que ya
 * excluye todo cálculo de dinero). Lo que se llevó no regresa al inventario:
 * sumar existencias es siempre a mano.
 */
app.delete('/:id{[0-9]+}', requireOwner, async (c) => {
  const s = c.get('session')
  const customer = await loadCustomer(c.env.DB, s.store, Number(c.req.param('id')))
  const now = nowIso()
  const contracts = `SELECT id FROM contracts WHERE customer_id = ${Number(customer.id)}`
  await c.env.DB.batch([
    stmt(c.env.DB, `UPDATE payments SET voided_at = ?, voided_by = ?, void_reason = 'Clienta quitada' WHERE contract_id IN (${contracts}) AND voided_at IS NULL`, now, s.userId),
    stmt(c.env.DB, `UPDATE payments SET deleted_at = ?, deleted_by = ? WHERE contract_id IN (${contracts}) AND deleted_at IS NULL`, now, s.userId),
    stmt(c.env.DB, `UPDATE contracts SET deleted_at = ?, deleted_by = ? WHERE customer_id = ? AND deleted_at IS NULL`, now, s.userId, customer.id),
    stmt(c.env.DB, `UPDATE customers SET deleted_at = ?, deleted_by = ? WHERE id = ?`, now, s.userId, customer.id),
    auditStmt(c.env.DB, { session: s, entity: 'customer', entityId: customer.id, action: 'delete', before: customer }),
  ])
  return c.json({ ok: true })
})

export default app
