import { Hono } from 'hono'
import { readJson } from '../lib/http'
import type { AppEnv } from '../lib/env'
import { all, one, run, stmt } from '../lib/db'
import { auditStmt } from '../lib/audit'
import { badRequest, conflict, notFound } from '../lib/errors'
import { addLine, assertCoversPaid, editLine, isCardDraft, removeLine, type LineBody, type LineRow } from '../lib/lines'
import { parsePlan, type PlanInput } from '../lib/schedule'
import { activateStmts, assertSignable, recordCardSaleStmts } from '../lib/signing'
import { deleteIfUnlinked } from '../lib/files'
import { requireOwner } from '../lib/auth'
import { buildLedger, suggestedLateFee, type InstallmentRow, type PaymentRow } from '../lib/payments'
import { PROGRESS_STEPS, hotelCharge, progressProblem, type Progress } from '../lib/items'
import { nowIso, todayISO } from '../lib/dates'
import { renderTemplate, scheduleAsSentence } from '../lib/template'
import { paidCents, recalculate, replacePlanStmts, rescheduleStmts } from '../lib/contractMoney'
import { centsToMXN } from '../lib/money'
import { pointsBalance } from '../lib/points'
import { contractTimeline } from '../lib/timeline'

const app = new Hono<AppEnv>()

export interface ContractFull extends Progress {
  id: number
  folio: string
  store_id: string
  customer_id: number | null
  seller_id: number
  session_id: number | null
  signed_at: string | null
  plan_id: number | null
  plan_name: string | null
  imported: number
  list_total_cents: number
  discount_cents: number
  total_cents: number
  signed_total_cents: number | null
  status: string
  printed_at: string | null
  notes: string | null
  created_at: string
}

export async function loadContract(db: D1Database, store: string, folio: string): Promise<ContractFull> {
  const contract = await one<ContractFull>(db, `SELECT * FROM contracts WHERE folio = ? AND store_id = ? AND deleted_at IS NULL`, folio, store)
  if (!contract) throw notFound('No se encontró ese folio en esta sucursal.')
  return contract
}

export async function contractDetail(db: D1Database, store: string, contract: ContractFull) {
  const customer = contract.customer_id
    ? await one<{ id: number; name: string; apellido: string; phone: string; wedding_date: string | null; status_id: number | null }>(
        db, `SELECT id, name, apellido, phone, wedding_date, status_id FROM customers WHERE id = ?`, contract.customer_id)
    : null
  const lineFiles = await all<{ contract_item_id: number; file_id: string }>(
    db,
    `SELECT cf.contract_item_id, cf.file_id FROM contract_item_files cf JOIN contract_items ci ON ci.id = cf.contract_item_id
      WHERE ci.contract_id = ? ORDER BY cf.rowid`, contract.id)
  const lines = (await all<LineRow>(
    db, `SELECT id, item_id, description, price_cents, line_kind, added_at, note FROM contract_items WHERE contract_id = ? ORDER BY sort, id`, contract.id))
    .map((l) => ({ ...l, files: lineFiles.filter((f) => f.contract_item_id === l.id).map((f) => f.file_id) }))
  const installments = await all<InstallmentRow & { pct: number | null }>(
    db, `SELECT id, seq, due_type, due_date, amount_cents, pct FROM installments WHERE contract_id = ? ORDER BY seq`, contract.id)
  const payments = await all<PaymentRow & { method: string; receipt_folio: string | null; collected_by: number; void_reason: string | null }>(
    db, `SELECT id, paid_at, amount_cents, installment_id, voided_at, method, receipt_folio, collected_by, void_reason
         FROM payments WHERE contract_id = ? AND deleted_at IS NULL ORDER BY paid_at, id`, contract.id)
  // El comprobante de un pago se guarda como un archivo más, atado al
  // contrato (kind = 'receipt'); `payment_id` es cómo la ficha lo empareja
  // con el abono al que pertenece, para el renglón «nota · fecha» de su
  // tarjeta en Documentos. Las fotos de un ajuste van con su renglón, no aquí.
  const documents = await all<{ id: string; kind: string; label: string | null; created_at: string; payment_id: number | null }>(
    db,
    `SELECT f.id, f.kind, f.label, f.created_at, pf.payment_id
       FROM files f
       LEFT JOIN payment_files pf ON pf.file_id = f.id
      WHERE f.contract_id = ? AND NOT EXISTS (SELECT 1 FROM contract_item_files cf WHERE cf.file_id = f.id)
      ORDER BY f.created_at`,
    contract.id)
  const item = await one<{ id: number; code: string; name: string; color: string | null; price_cents: number }>(
    db,
    `SELECT i.id, i.code, i.name, i.color, i.price_cents
     FROM contract_items ci JOIN items i ON i.id = ci.item_id
     WHERE ci.contract_id = ? AND ci.line_kind = 'dress'
     LIMIT 1`,
    contract.id)
  const seller = await one<{ name: string }>(db, `SELECT name FROM users WHERE id = ?`, contract.seller_id)
  const storeRow = await one<{ name: string; address: string; hotel_daily_cents: number; hotel_free_days: number; late_fee_pct: number; min_days_before_wedding: number }>(
    db, `SELECT name, address, hotel_daily_cents, hotel_free_days, late_fee_pct, min_days_before_wedding FROM stores WHERE id = ?`, store)

  const today = todayISO()
  const ledger = buildLedger(contract.total_cents, installments, payments, today)
  const hotel = hotelCharge(contract.delivered_at ? null : contract.ready_notified_at, today, storeRow?.hotel_free_days ?? 0, storeRow?.hotel_daily_cents ?? 0)
  const late_fee = suggestedLateFee(ledger, {
    dressPriceCents: lines.find((l) => l.line_kind === 'dress')?.price_cents ?? 0,
    discountCents: contract.discount_cents,
    lateFeePct: storeRow?.late_fee_pct ?? 0,
    today,
  })

  // Cada cambio de valor, con su motivo: la historia que explica el total.
  const adjustments = await all<{ id: number; delta_cents: number; reason: string; total_before_cents: number; total_after_cents: number; created_at: string; by_name: string | null }>(
    db,
    `SELECT a.id, a.delta_cents, a.reason, a.total_before_cents, a.total_after_cents, a.created_at, u.name AS by_name
       FROM contract_adjustments a LEFT JOIN users u ON u.id = a.created_by
      WHERE a.contract_id = ? ORDER BY a.created_at DESC, a.id DESC`,
    contract.id)
  const points_balance = contract.customer_id ? await pointsBalance(db, contract.customer_id) : 0

  // El historial de sólo lectura del pie de la ficha (comentarios incluidos).
  const timeline = await contractTimeline(db, contract)

  // El avance del vestido en este contrato, y por qué un paso todavía no toca.
  const progress = PROGRESS_STEPS.map((step) => ({
    action: step.action, label: step.label, at: contract[step.column],
    problem: contract[step.column] ? null : progressProblem(contract, step.action, ledger.balance_cents),
  }))

  return { contract, customer, lines, installments, payments, documents, item, ledger, hotel, late_fee, store: storeRow, seller, adjustments, points_balance, timeline, progress }
}

app.get('/:folio', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  return c.json(await contractDetail(c.env.DB, s.store, contract))
})

const freshDetail = async (db: D1Database, store: string, folio: string) =>
  contractDetail(db, store, await loadContract(db, store, folio))

/**
 * Lo que la clienta se lleva o se le cobra, antes o después de firmar: algo del
 * inventario, un envío, un ajuste del vestido o cualquier otro concepto. Lo
 * hacen la dueña y las vendedoras; todo queda en el historial. (Todo es POST
 * porque las vendedoras no alcanzan ningún PATCH ni DELETE.)
 */
app.post('/:folio/lines', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  await addLine(c.env.DB, s, contract, await readJson<LineBody>(c))
  // Un contrato liquidado vuelve a «activo»: ahora debe lo que se agregó.
  await recalculate(c.env.DB, contract.id)
  return c.json(await freshDetail(c.env.DB, s.store, contract.folio), 201)
})

app.post('/:folio/lines/:lineId{[0-9]+}/edit', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  const gone = await editLine(c.env.DB, s, contract, Number(c.req.param('lineId')), await readJson<LineBody>(c))
  await recalculate(c.env.DB, contract.id)
  await deleteIfUnlinked(c.env.DB, c.env.R2, gone)
  return c.json(await freshDetail(c.env.DB, s.store, contract.folio))
})

app.post('/:folio/lines/:lineId{[0-9]+}/remove', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  const gone = await removeLine(c.env.DB, s, contract, Number(c.req.param('lineId')))
  await recalculate(c.env.DB, contract.id)
  await deleteIfUnlinked(c.env.DB, c.env.R2, gone)
  return c.json(await freshDetail(c.env.DB, s.store, contract.folio))
})

/**
 * El plan de pago de esta clienta, completo: reemplaza al anterior. Los abonos
 * ya hechos no se tocan, se acomodan sobre el plan nuevo.
 */
app.post('/:folio/plan', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  if (!['active', 'paid', 'delivered'].includes(contract.status) && !isCardDraft(contract)) {
    throw conflict('Este contrato todavía no se firma: su plan se arma en la sesión de venta.')
  }
  const body = await readJson<PlanInput>(c)
  const discount = readDiscount(body.discount_cents, contract)
  const total = contract.total_cents + contract.discount_cents - discount
  await assertCoversPaid(c.env.DB, contract.id, total)
  const { schedule, name } = parsePlan(body.rows, total)
  const before = await all<{ seq: number; due_type: string; due_date: string | null; amount_cents: number; pct: number | null }>(
    c.env.DB, `SELECT seq, due_type, due_date, amount_cents, pct FROM installments WHERE contract_id = ? ORDER BY seq`, contract.id)

  await c.env.DB.batch([
    ...replacePlanStmts(c.env.DB, contract.id, schedule),
    stmt(c.env.DB, `UPDATE contracts SET plan_id = NULL, plan_name = ?, discount_cents = ?, total_cents = ?, schedule_generated_on = ?, updated_at = ? WHERE id = ?`,
      name, discount, total, todayISO(), nowIso(), contract.id),
    auditStmt(c.env.DB, { session: s, entity: 'contract', entityId: contract.id, action: 'plan',
      before: { schedule: before, discount_cents: contract.discount_cents, total_cents: contract.total_cents },
      after: { schedule, discount_cents: discount, total_cents: total,
        summary: `${scheduleAsSentence(schedule)}${discount !== contract.discount_cents ? ` · descuento ${centsToMXN(discount)}` : ''}` } }),
  ])
  await recalculate(c.env.DB, contract.id)
  return c.json(await freshDetail(c.env.DB, s.store, contract.folio))
})

/**
 * Firmar desde la ficha: lo mismo que en la sesión de venta. Aquí es donde se
 * vuelve venta y se descuenta del inventario.
 */
app.post('/:folio/sign', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  if (contract.status !== 'draft') throw conflict('Ese contrato ya no es un borrador.')
  if (!isCardDraft(contract)) throw conflict('Este contrato se firma en su sesión de venta.')
  const lines = await one<{ n: number }>(c.env.DB, `SELECT COUNT(*) AS n FROM contract_items WHERE contract_id = ?`, contract.id)
  if (!lines?.n) throw conflict('Agrega primero lo que se lleva.')
  await assertSignable(c.env.DB, contract)
  const now = nowIso()
  await c.env.DB.batch([
    ...recordCardSaleStmts(c.env.DB, s, contract, now),
    ...(await activateStmts(c.env.DB, s, contract, now)),
  ])
  await recalculate(c.env.DB, contract.id)
  return c.json(await freshDetail(c.env.DB, s.store, contract.folio))
})

/** El descuento: en pesos, sin pasarse de lo que cuesta todo. */
export function readDiscount(raw: unknown, contract: { total_cents: number; discount_cents: number }): number {
  const cents = raw === undefined ? contract.discount_cents : Math.trunc(Number(raw))
  if (!Number.isFinite(cents) || cents < 0) throw badRequest('El descuento no es válido.')
  if (cents > contract.total_cents + contract.discount_cents) throw badRequest('El descuento no puede ser mayor que el total.')
  return cents
}

/** El avance del vestido en este contrato: costura, aviso y entrega. */
app.post('/:folio/progress', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  if (!['active', 'paid', 'delivered'].includes(contract.status)) throw conflict('Ese contrato no está vigente.')
  const { action } = await readJson<{ action?: string }>(c)
  const step = PROGRESS_STEPS.find((p) => p.action === action)
  if (!step) throw badRequest('Ese paso no existe.')
  const problem = progressProblem(contract, step.action, contract.total_cents - await paidCents(c.env.DB, contract.id))
  if (problem) throw conflict(problem)
  const now = nowIso()
  await c.env.DB.batch([
    stmt(c.env.DB, `UPDATE contracts SET ${step.column} = ?, updated_at = ?${step.action === 'deliver' ? ", status = 'delivered'" : ''} WHERE id = ?`, now, now, contract.id),
    auditStmt(c.env.DB, { session: s, entity: 'contract', entityId: contract.id, action: 'progress', after: { step: step.action, label: step.label } }),
  ])
  return c.json(await freshDetail(c.env.DB, s.store, contract.folio))
})

/**
 * Ajuste del valor del contrato: [+/−] y un monto, con el motivo obligatorio.
 * Lo pueden hacer la dueña y las vendedoras. El total nuevo no puede quedar
 * debajo de lo ya pagado (para devolver dinero primero se cancela un abono), y
 * el calendario se mueve con la misma regla que un renglón agregado.
 */
app.post('/:folio/adjust', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  // También en el borrador que se arma en la ficha. El de una sesión de venta no:
  // ahí el precio se mueve con el descuento, en su paso de condiciones.
  if (!['active', 'paid', 'delivered'].includes(contract.status) && !isCardDraft(contract)) {
    throw conflict('Este contrato todavía no se firma: su valor se cambia en la sesión de venta.')
  }
  const body = await readJson<{ delta_cents?: number; reason?: string }>(c)
  const delta = Math.trunc(Number(body.delta_cents))
  const reason = String(body.reason ?? '').trim()
  if (!Number.isFinite(delta) || delta === 0) throw badRequest('Escribe el monto del ajuste.')
  if (!reason) throw badRequest('Escribe por qué cambia el valor del contrato.')

  const after = contract.total_cents + delta
  await assertCoversPaid(c.env.DB, contract.id, after)

  const now = nowIso()
  await c.env.DB.batch([
    stmt(c.env.DB,
      `INSERT INTO contract_adjustments (contract_id, store_id, delta_cents, reason, total_before_cents, total_after_cents, created_by)
       VALUES (?,?,?,?,?,?,?)`,
      contract.id, s.store, delta, reason, contract.total_cents, after, s.userId),
    stmt(c.env.DB, `UPDATE contracts SET total_cents = ?, updated_at = ? WHERE id = ?`, after, now, contract.id),
    ...(await rescheduleStmts(c.env.DB, contract.id, after)),
    auditStmt(c.env.DB, { session: s, entity: 'contract', entityId: contract.id, action: 'adjust', before: { total_cents: contract.total_cents }, after: { total_cents: after, delta_cents: delta, reason } }),
  ])
  await recalculate(c.env.DB, contract.id)
  return c.json(await contractDetail(c.env.DB, s.store, await loadContract(c.env.DB, s.store, contract.folio)))
})

/**
 * Un comentario: se escribe y se guarda, y queda en el historial de la ficha.
 * No se edita ni se borra (POST, también para las vendedoras).
 */
app.post('/:folio/comments', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  const body = await readJson<{ body?: string }>(c)
  const text = String(body.body ?? '').trim().slice(0, 4000)
  if (!text) throw badRequest('Escribe el comentario.')
  await c.env.DB.batch([
    stmt(c.env.DB, `INSERT INTO contract_comments (contract_id, store_id, body, created_by) VALUES (?,?,?,?)`, contract.id, s.store, text, s.userId),
    auditStmt(c.env.DB, { session: s, entity: 'contract', entityId: contract.id, action: 'comment', after: { body: text } }),
  ])
  return c.json({ timeline: await contractTimeline(c.env.DB, contract) }, 201)
})

/** Datos ya armados para las dos hojas: medidas y contrato. */
app.get('/:folio/print', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  const detail = await contractDetail(c.env.DB, s.store, contract)
  const template = await one<{ contract_template: string }>(c.env.DB, `SELECT contract_template FROM stores WHERE id = ?`, s.store)

  const schedule = detail.installments.map((i) => ({
    seq: i.seq, due_type: i.due_type, due_date: i.due_date, amount_cents: i.amount_cents, pct: i.pct,
  }))
  const body = renderTemplate(template?.contract_template ?? '', {
    bride_name: detail.customer?.name ?? '',
    apellido: detail.customer?.apellido ?? '',
    phone: detail.customer?.phone ?? '',
    wedding_date: detail.customer?.wedding_date ?? null,
    dress: detail.item?.name ?? detail.lines.find((l) => l.line_kind === 'dress')?.description ?? '',
    code: detail.item?.code ?? '',
    color: detail.item?.color ?? '',
    total_cents: contract.total_cents,
    anticipo_cents: schedule[0]?.amount_cents ?? 0,
    plan_name: contract.plan_name ?? '',
    schedule,
    accessories: detail.lines.filter((l) => l.line_kind !== 'dress')
      .map((l) => ({ ...l, description: l.note ? `${l.description}: ${l.note.replace(/\s+/g, ' ')}` : l.description })),
    store: detail.store?.name ?? '',
    address: detail.store?.address ?? '',
    folio: contract.folio,
    date: (contract.signed_at ?? nowIso()).slice(0, 10),
  })
  return c.json({ ...detail, contract_body: body })
})

/**
 * Más adelante la misma hoja física se firma dos veces más: el bloque de
 * ajustes y el de entrega. Son fotos adicionales contra el mismo contrato,
 * tomadas desde la vista del contrato, no desde la sesión.
 */
app.post('/:folio/documents', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  const body = await readJson<{ file_id?: string; kind?: string }>(c)
  const kind = body.kind
  if (kind !== 'adjustments' && kind !== 'delivery' && kind !== 'receipt') {
    throw badRequest('Ese tipo de documento no se agrega desde aquí.')
  }
  // Sólo una foto suelta o ya de este contrato: no se puede tomar la de otro
  // contrato (su contrato firmado, por ejemplo) y cambiarle de dueño.
  const file = await one<{ id: string }>(c.env.DB,
    `SELECT id FROM files WHERE id = ? AND store_id = ? AND (contract_id IS NULL OR contract_id = ?)`, String(body.file_id), s.store, contract.id)
  if (!file) throw notFound('No se encontró esa foto.')
  await c.env.DB.batch([
    stmt(c.env.DB, `UPDATE files SET contract_id = ?, kind = ? WHERE id = ?`, contract.id, kind, file.id),
    auditStmt(c.env.DB, { session: s, entity: 'file', entityId: file.id, action: 'attach', after: { contract: contract.folio, kind } }),
  ])
  return c.json({ ok: true })
})

/** Quitar un documento agregado con nombre propio. Los del contrato no se quitan. */
app.post('/:folio/documents/:fileId/remove', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  const file = await one<{ id: string; label: string }>(c.env.DB,
    `SELECT id, label FROM files WHERE id = ? AND contract_id = ? AND label IS NOT NULL`, c.req.param('fileId'), contract.id)
  if (!file) throw notFound('Ese documento no se puede quitar.')
  await c.env.DB.batch([
    stmt(c.env.DB, `UPDATE files SET contract_id = NULL WHERE id = ?`, file.id),
    auditStmt(c.env.DB, { session: s, entity: 'file', entityId: file.id, action: 'document_removed', before: { contract: contract.folio, label: file.label } }),
  ])
  await deleteIfUnlinked(c.env.DB, c.env.R2, [file.id])
  return c.json({ ok: true })
})

/**
 * Traspaso: el saldo pagado se mueve a otro contrato. Se niega en cuanto el
 * vestido entró a costura. (La pantalla queda para el siguiente paso; aquí vive
 * la regla.)
 */
app.post('/:folio/transfer', requireOwner, async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  const body = await readJson<{ to_folio?: string; expires_at?: string | null }>(c)

  if (contract.tailoring_started_at !== null) {
    throw conflict('Ya no se puede traspasar: el vestido entró a costura.')
  }

  const detail = await contractDetail(c.env.DB, s.store, contract)
  if (detail.ledger.paid_cents <= 0) throw conflict('Ese contrato no tiene pagos que traspasar.')

  const target = body.to_folio ? await loadContract(c.env.DB, s.store, body.to_folio) : null
  const now = nowIso()
  const created = await run(
    c.env.DB,
    `INSERT INTO credits (store_id, from_contract_id, to_contract_id, amount_cents, expires_at, status)
     VALUES (?,?,?,?,?,?)`,
    s.store, contract.id, target?.id ?? null, detail.ledger.paid_cents, body.expires_at ?? null, target ? 'applied' : 'open',
  )
  await c.env.DB.batch([
    stmt(c.env.DB, `UPDATE contracts SET status = 'transferred', closed_at = ?, updated_at = ? WHERE id = ?`, now, now, contract.id),
    ...(target ? [stmt(c.env.DB, `UPDATE contracts SET credit_applied_cents = credit_applied_cents + ?, updated_at = ? WHERE id = ?`, detail.ledger.paid_cents, now, target.id)] : []),
    auditStmt(c.env.DB, { session: s, entity: 'contract', entityId: contract.id, action: 'transfer', after: { credit_id: created.meta.last_row_id, to: target?.folio ?? null } }),
  ])
  return c.json({ credit_id: Number(created.meta.last_row_id), amount_cents: detail.ledger.paid_cents })
})

export default app
