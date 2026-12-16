import { Hono, type Context } from 'hono'
import { readJson } from '../lib/http'
import type { AppEnv, Session } from '../lib/env'
import { all, one, stmt } from '../lib/db'
import { auditStmt } from '../lib/audit'
import { badRequest, conflict, notFound } from '../lib/errors'
import { requireOwner } from '../lib/auth'
import { isDate, nowIso, todayISO } from '../lib/dates'
import { csvResponse, toCsv } from '../lib/csv'
import { loadContract, contractDetail } from './contracts'
import { recalculate } from '../lib/contractMoney'
import { pointsBalance } from '../lib/points'

const app = new Hono<AppEnv>()

interface PeriodPayment {
  id: number; paid_at: string; amount_cents: number; method: string; receipt_folio: string | null
  voided_at: string | null; void_reason: string | null
  folio: string; bride: string
}

function periodRange(c: Context<AppEnv>): [string, string] {
  const from = c.req.query('from') ?? ''
  const to = c.req.query('to') ?? ''
  if (!isDate(from) || !isDate(to)) throw badRequest('Faltan las fechas del periodo.')
  if (from > to) throw badRequest('«Desde» no puede ser posterior a «hasta».')
  return [from, to]
}

/** El rollo completo: todos los abonos de la sucursal en el periodo, cancelados incluidos. */
app.get('/', requireOwner, async (c) => {
  const s = c.get('session')
  const [from, to] = periodRange(c)
  const rows = await all<PeriodPayment>(
    c.env.DB,
    `SELECT p.id, p.paid_at, p.amount_cents, p.method, p.receipt_folio, p.voided_at, p.void_reason,
            ct.folio, TRIM(cu.name || ' ' || IFNULL(cu.apellido, '')) AS bride
       FROM payments p
       JOIN contracts ct ON ct.id = p.contract_id
       LEFT JOIN customers cu ON cu.id = ct.customer_id
      WHERE p.store_id = ? AND p.deleted_at IS NULL AND p.paid_at BETWEEN ? AND ?
      ORDER BY p.paid_at DESC, p.id DESC`,
    s.store, from, to,
  )
  return c.json({
    from, to, payments: rows,
    total_cents: rows.filter((r) => !r.voided_at).reduce((sum, r) => sum + r.amount_cents, 0),
  })
})

app.get('/export', requireOwner, async (c) => {
  const s = c.get('session')
  const [from, to] = periodRange(c)
  const rows = await all<PeriodPayment>(
    c.env.DB,
    `SELECT p.id, p.paid_at, p.amount_cents, p.method, p.receipt_folio, p.voided_at, p.void_reason,
            ct.folio, TRIM(cu.name || ' ' || IFNULL(cu.apellido, '')) AS bride
       FROM payments p
       JOIN contracts ct ON ct.id = p.contract_id
       LEFT JOIN customers cu ON cu.id = ct.customer_id
      WHERE p.store_id = ? AND p.deleted_at IS NULL AND p.paid_at BETWEEN ? AND ?
      ORDER BY p.paid_at DESC, p.id DESC`,
    s.store, from, to,
  )
  const columns = ['id', 'paid_at', 'folio', 'bride', 'amount_cents', 'method', 'receipt_folio', 'voided_at', 'void_reason']
  return csvResponse('pagos.csv', toCsv(columns, rows))
})

/**
 * Un pago no se puede escribir sin al menos un archivo adjunto. El pago, sus
 * archivos y el recálculo del saldo van en un solo batch de D1.
 */
app.post('/', async (c) => {
  const s = c.get('session')
  const body = await readJson<{
    folio?: string; amount_cents?: number; paid_at?: string; method?: string
    receipt_folio?: string; installment_id?: number | null; file_ids?: string[]
  }>(c)

  const contract = await loadContract(c.env.DB, s.store, String(body.folio ?? ''))
  if (!['active', 'paid', 'delivered'].includes(contract.status)) {
    throw conflict('Ese contrato no está vigente. No se le pueden registrar abonos.')
  }

  const amount = Math.trunc(Number(body.amount_cents ?? 0))
  if (!Number.isFinite(amount) || amount <= 0) throw badRequest('El monto del abono debe ser mayor a cero.')
  const paidAt = String(body.paid_at ?? todayISO())
  if (!isDate(paidAt)) throw badRequest('La fecha del abono no es válida.')
  const method = body.method === 'transfer' ? 'transfer' : body.method === 'cash' ? 'cash' : body.method === 'points' ? 'points' : null
  if (!method) throw badRequest('Elige si fue efectivo, transferencia o puntos.')

  // Con puntos no hay nota ni foto que tomar: el comprobante es el propio
  // movimiento de puntos, que queda en el historial de la clienta. 1 punto = $1.
  if (method === 'points') {
    if (amount % 100 !== 0) throw badRequest('Con puntos sólo se pagan pesos completos: 1 punto = $1.')
    if (!contract.customer_id) throw conflict('Este contrato no tiene clienta a quien descontarle puntos.')
    const available = await pointsBalance(c.env.DB, contract.customer_id)
    if (amount / 100 > available) throw conflict(`La clienta tiene ${available} puntos; no alcanzan para $${amount / 100}.`, 'not_enough_points')
  }

  const fileIds = (body.file_ids ?? []).filter((id) => typeof id === 'string' && id.length > 0)
  if (fileIds.length === 0 && method !== 'points') {
    throw conflict('Un abono no se puede registrar sin el comprobante. Toma la foto antes de guardar.')
  }
  if (fileIds.length > 0) {
    // Sólo fotos sueltas o ya de este contrato: no se puede tomar prestado el
    // archivo de otro contrato y cambiarle de dueño.
    const files = await all<{ id: string }>(
      c.env.DB,
      `SELECT id FROM files WHERE store_id = ? AND (contract_id IS NULL OR contract_id = ?)
          AND id IN (${fileIds.map(() => '?').join(',')})`,
      s.store, contract.id, ...fileIds,
    )
    if (files.length !== fileIds.length) throw notFound('Alguna de las fotos ya no existe. Vuelve a tomarla.')
  }

  let installmentId: number | null = null
  if (body.installment_id) {
    const target = await one<{ id: number }>(
      c.env.DB, `SELECT id FROM installments WHERE id = ? AND contract_id = ?`, Number(body.installment_id), contract.id)
    if (!target) throw badRequest('Esa parcialidad no pertenece a este contrato.')
    installmentId = target.id
  }

  // El abono, sus comprobantes, los puntos que se usaron y la bitácora van en
  // un solo batch (una transacción): nunca queda un pago sin su foto ni unos
  // puntos descontados sin abono. D1 escribe de uno en uno, así que dentro del
  // batch el abono recién insertado es el `MAX(id)` de este contrato.
  const newId = `(SELECT MAX(id) FROM payments WHERE contract_id = ${Number(contract.id)})`
  const batch = await c.env.DB.batch<{ id: number }>([
    stmt(c.env.DB,
      `INSERT INTO payments (contract_id, store_id, paid_at, amount_cents, method, receipt_folio, collected_by, installment_id)
       VALUES (?,?,?,?,?,?,?,?) RETURNING id`,
      contract.id, s.store, paidAt, amount, method, String(body.receipt_folio ?? '').trim() || null, s.userId, installmentId),
    ...fileIds.map((id) => stmt(c.env.DB, `INSERT INTO payment_files (payment_id, file_id) VALUES (${newId}, ?)`, id)),
    ...fileIds.map((id) => stmt(c.env.DB, `UPDATE files SET contract_id = ?, kind = 'receipt' WHERE id = ?`, contract.id, id)),
    ...(method === 'points'
      ? [stmt(c.env.DB,
          `INSERT INTO customer_points (store_id, customer_id, points, kind, reason, payment_id, contract_id, created_by)
           VALUES (?,?,?, 'payment', ?, ${newId}, ?, ?)`,
          s.store, contract.customer_id, -(amount / 100), `Pago del contrato ${contract.folio}`, contract.id, s.userId)]
      : []),
    stmt(c.env.DB,
      `INSERT INTO audit_log (user_id, store_id, entity, entity_id, action, after)
       VALUES (?, ?, 'payment', ${newId}, 'create', ?)`,
      s.userId, s.store, JSON.stringify({ folio: contract.folio, amount_cents: amount, method })),
  ])
  const paymentId = Number(batch[0]?.results?.[0]?.id)
  if (!paymentId) throw conflict('No se pudo registrar el abono. Vuelve a intentar.')

  const ledger = await recalculate(c.env.DB, contract.id)

  return c.json({ payment_id: paymentId, ledger }, 201)
})

interface PaymentToVoid { id: number; contract_id: number; voided_at: string | null; amount_cents: number; method: string; customer_id: number | null; folio: string }

async function loadPayment(db: D1Database, store: string, id: number): Promise<PaymentToVoid> {
  const payment = await one<PaymentToVoid>(db,
    `SELECT p.id, p.contract_id, p.voided_at, p.amount_cents, p.method, ct.customer_id, ct.folio
       FROM payments p JOIN contracts ct ON ct.id = p.contract_id
      WHERE p.id = ? AND p.store_id = ? AND p.deleted_at IS NULL`, id, store)
  if (!payment) throw notFound('No se encontró ese abono.')
  return payment
}

/**
 * Cancelar un abono: deja de contar (el saldo, los reportes y las comisiones
 * sólo suman abonos vigentes). Uno pagado con puntos le devuelve los puntos a
 * la clienta, con un renglón nuevo: el historial nunca se borra.
 */
function voidStmts(db: D1Database, s: Session, payment: PaymentToVoid, reason: string): D1PreparedStatement[] {
  if (payment.voided_at) return []
  return [
    stmt(db, `UPDATE payments SET voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ?`, nowIso(), s.userId, reason, payment.id),
    ...(payment.method === 'points' && payment.customer_id
      ? [stmt(db,
          `INSERT INTO customer_points (store_id, customer_id, points, kind, reason, payment_id, contract_id, created_by)
           VALUES (?,?,?, 'payment_void', ?, ?, ?, ?)`,
          s.store, payment.customer_id, payment.amount_cents / 100,
          `Se canceló el pago con puntos del contrato ${payment.folio}: ${reason}`, payment.id, payment.contract_id, s.userId)]
      : []),
  ]
}

/**
 * Los pagos sólo se agregan. Una corrección es una cancelación de la dueña con
 * motivo más un pago nuevo; el renglón cancelado se queda a la vista.
 */
app.post('/:id{[0-9]+}/void', requireOwner, async (c) => {
  const s = c.get('session')
  const body = await readJson<{ reason?: string }>(c)
  const reason = String(body.reason ?? '').trim()
  if (!reason) throw badRequest('Escribe el motivo de la cancelación.')
  const payment = await loadPayment(c.env.DB, s.store, Number(c.req.param('id')))
  if (payment.voided_at) throw conflict('Ese abono ya estaba cancelado.')

  await c.env.DB.batch([
    ...voidStmts(c.env.DB, s, payment, reason),
    auditStmt(c.env.DB, { session: s, entity: 'payment', entityId: payment.id, action: 'void', before: { amount_cents: payment.amount_cents }, after: { reason } }),
  ])
  const ledger = await recalculate(c.env.DB, payment.contract_id)
  return c.json({ ok: true, ledger })
})

/**
 * Quitar un abono (desde el rollo de pagos). A diferencia de cancelarlo, deja
 * de verse en las listas; igual que cancelarlo, deja de contar en todo. El
 * renglón se queda en la base con quién y cuándo.
 */
app.delete('/:id{[0-9]+}', requireOwner, async (c) => {
  const s = c.get('session')
  const payment = await loadPayment(c.env.DB, s.store, Number(c.req.param('id')))
  await c.env.DB.batch([
    ...voidStmts(c.env.DB, s, payment, 'Quitado del rollo de pagos'),
    stmt(c.env.DB, `UPDATE payments SET deleted_at = ?, deleted_by = ? WHERE id = ?`, nowIso(), s.userId, payment.id),
    auditStmt(c.env.DB, { session: s, entity: 'payment', entityId: payment.id, action: 'delete', before: { amount_cents: payment.amount_cents, folio: payment.folio } }),
  ])
  await recalculate(c.env.DB, payment.contract_id)
  return c.json({ ok: true })
})

/** Lo que hace falta para el formulario: la parcialidad que toca y su monto. */
app.get('/next/:folio', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  const detail = await contractDetail(c.env.DB, s.store, contract)
  return c.json({
    folio: contract.folio,
    next_due: detail.ledger.next_due,
    balance_cents: detail.ledger.balance_cents,
    suggested_amount_cents: detail.ledger.next_due?.remaining_cents ?? 0,
    today: todayISO(),
  })
})

export default app
