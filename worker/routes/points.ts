import { Hono } from 'hono'
import { readJson } from '../lib/http'
import type { AppEnv } from '../lib/env'
import { all, one, stmt } from '../lib/db'
import { auditStmt } from '../lib/audit'
import { badRequest, conflict, notFound } from '../lib/errors'
import { pointsBalance } from '../lib/points'

/**
 * Puntos de una clienta. La dueña y las vendedoras los suman y los restan a
 * mano —no hay ninguna regla automática— y cada movimiento pide un comentario
 * de por qué. El historial completo (manuales, pagos con puntos y pagos
 * cancelados que los devolvieron) es el «feed» de la ficha.
 */
const app = new Hono<AppEnv>()

interface Entry {
  id: number; points: number; kind: string; reason: string; created_at: string
  folio: string | null; by_name: string | null
}

async function loadCustomer(db: D1Database, store: string, id: number) {
  const customer = await one<{ id: number }>(db, `SELECT id FROM customers WHERE id = ? AND store_id = ?`, id, store)
  if (!customer) throw notFound('No se encontró esa clienta en esta sucursal.')
  return customer
}

export async function pointsFeed(db: D1Database, customerId: number): Promise<{ balance: number; entries: Entry[] }> {
  const entries = await all<Entry>(
    db,
    `SELECT cp.id, cp.points, cp.kind, cp.reason, cp.created_at, ct.folio, u.name AS by_name
       FROM customer_points cp
       LEFT JOIN contracts ct ON ct.id = cp.contract_id
       LEFT JOIN users u ON u.id = cp.created_by
      WHERE cp.customer_id = ?
      ORDER BY cp.created_at DESC, cp.id DESC`,
    customerId)
  return { balance: entries.reduce((sum, e) => sum + e.points, 0), entries }
}

app.get('/:customerId{[0-9]+}', async (c) => {
  const s = c.get('session')
  const customer = await loadCustomer(c.env.DB, s.store, Number(c.req.param('customerId')))
  return c.json(await pointsFeed(c.env.DB, customer.id))
})

app.post('/:customerId{[0-9]+}', async (c) => {
  const s = c.get('session')
  const customer = await loadCustomer(c.env.DB, s.store, Number(c.req.param('customerId')))
  const body = await readJson<{ points?: number; reason?: string }>(c)
  const points = Number(body.points)
  const reason = String(body.reason ?? '').trim()
  if (!Number.isInteger(points) || points === 0) throw badRequest('Escribe cuántos puntos se suman o se restan (números enteros).')
  if (Math.abs(points) > 10_000_000) throw badRequest('Esa cantidad de puntos no parece correcta.')
  if (!reason) throw badRequest('Escribe por qué se suman o se restan los puntos.')
  const balance = await pointsBalance(c.env.DB, customer.id)
  if (balance + points < 0) throw conflict(`La clienta sólo tiene ${balance} puntos: no se le pueden restar ${-points}.`, 'not_enough_points')

  await c.env.DB.batch([
    stmt(c.env.DB,
      `INSERT INTO customer_points (store_id, customer_id, points, kind, reason, created_by) VALUES (?,?,?, 'manual', ?, ?)`,
      s.store, customer.id, points, reason, s.userId),
    auditStmt(c.env.DB, { session: s, entity: 'customer', entityId: customer.id, action: points > 0 ? 'points_add' : 'points_remove', after: { points, reason } }),
  ])
  return c.json(await pointsFeed(c.env.DB, customer.id), 201)
})

export default app
