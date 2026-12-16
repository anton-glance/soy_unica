import { Hono } from 'hono'
import { readJson } from '../lib/http'
import type { AppEnv } from '../lib/env'
import { all, one, run, stmt } from '../lib/db'
import { auditStmt } from '../lib/audit'
import { badRequest, conflict, notFound } from '../lib/errors'
import { requireOwner } from '../lib/auth'
import { buildLedger, suggestedLateFee, type InstallmentRow, type PaymentRow } from '../lib/payments'
import { hotelCharge } from '../lib/items'
import { nowIso, todayISO } from '../lib/dates'
import { renderTemplate } from '../lib/template'
import { paidCents, recalculate, shiftScheduleStmts } from '../lib/contractMoney'
import { pointsBalance } from '../lib/points'
import { contractTimeline } from '../lib/timeline'

const app = new Hono<AppEnv>()

export interface ContractFull {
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
    ? await one<{ id: number; name: string; apellido: string; phone: string; wedding_date: string | null }>(
        db, `SELECT id, name, apellido, phone, wedding_date FROM customers WHERE id = ?`, contract.customer_id)
    : null
  const lines = await all<{ id: number; item_id: number | null; description: string; price_cents: number; line_kind: string; added_at: string | null }>(
    db, `SELECT id, item_id, description, price_cents, line_kind, added_at FROM contract_items WHERE contract_id = ? ORDER BY sort, id`, contract.id)
  const installments = await all<InstallmentRow>(
    db, `SELECT id, seq, due_type, due_date, amount_cents FROM installments WHERE contract_id = ? ORDER BY seq`, contract.id)
  const payments = await all<PaymentRow & { method: string; receipt_folio: string | null; collected_by: number; void_reason: string | null }>(
    db, `SELECT id, paid_at, amount_cents, installment_id, voided_at, method, receipt_folio, collected_by, void_reason
         FROM payments WHERE contract_id = ? AND deleted_at IS NULL ORDER BY paid_at, id`, contract.id)
  // El comprobante de un pago se guarda como un archivo más, atado al
  // contrato (kind = 'receipt'); `payment_id` es cómo la ficha lo empareja
  // con el abono al que pertenece, para el renglón «nota · fecha» de su
  // tarjeta en Documentos.
  const documents = await all<{ id: string; kind: string; created_at: string; payment_id: number | null }>(
    db,
    `SELECT f.id, f.kind, f.created_at, pf.payment_id
       FROM files f
       LEFT JOIN payment_files pf ON pf.file_id = f.id
      WHERE f.contract_id = ? ORDER BY f.created_at`,
    contract.id)
  // Por el renglón del contrato, no por items.contract_id: ese sólo se sella al
  // firmar, y la hoja de medidas se imprime antes. Si no, el modelo y el color
  // salían en blanco justo en la hoja que los necesita.
  const item = await one<{ id: number; code: string; name: string; color: string | null; status: string; ready_notified_at: string | null; price_cents: number }>(
    db,
    `SELECT i.id, i.code, i.name, i.color, i.status, i.ready_notified_at, i.price_cents
     FROM contract_items ci JOIN items i ON i.id = ci.item_id
     WHERE ci.contract_id = ? AND ci.line_kind = 'dress'
     LIMIT 1`,
    contract.id)
  const seller = await one<{ name: string }>(db, `SELECT name FROM users WHERE id = ?`, contract.seller_id)
  const storeRow = await one<{ name: string; address: string; hotel_daily_cents: number; hotel_free_days: number; late_fee_pct: number }>(
    db, `SELECT name, address, hotel_daily_cents, hotel_free_days, late_fee_pct FROM stores WHERE id = ?`, store)

  const today = todayISO()
  const ledger = buildLedger(contract.total_cents, installments, payments, today)
  const hotel = hotelCharge(item?.ready_notified_at ?? null, today, storeRow?.hotel_free_days ?? 0, storeRow?.hotel_daily_cents ?? 0)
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

  return { contract, customer, lines, installments, payments, documents, item, ledger, hotel, late_fee, store: storeRow, seller, adjustments, points_balance, timeline }
}

app.get('/:folio', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  return c.json(await contractDetail(c.env.DB, s.store, contract))
})

/**
 * Una accesorio que la novia compra después de firmar: sin sesión, sin
 * medidas, sin contrato nuevo — se agrega al que ya tiene y se suma a lo que
 * debe. Sólo accesorios: un vestido siempre necesita sesión y medidas.
 * (docs/NEXT.md, «Accesorios después del contrato».)
 */
app.post('/:folio/accessories', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  if (!['active', 'paid', 'delivered'].includes(contract.status)) {
    throw conflict('Sólo se pueden agregar accesorios a un contrato ya firmado.')
  }
  const body = await readJson<{ item_id?: number }>(c)
  const item = await one<{ id: number; code: string; name: string; kind: string; quantity: number | null; price_cents: number; needs_review: number }>(
    c.env.DB, `SELECT id, code, name, kind, quantity, price_cents, needs_review FROM items WHERE id = ? AND store_id = ?`, Number(body.item_id), s.store,
  )
  if (!item) throw notFound('No se encontró ese artículo.')
  if (item.kind === 'dress') throw badRequest('Sólo se pueden agregar accesorios después de firmado el contrato.')
  if (item.price_cents <= 0 || item.needs_review) {
    throw conflict(`«${item.name}» no tiene precio o está por verificar. Complétalo en Inventario antes de agregarlo.`, 'needs_price')
  }
  // Esta venta es inmediata, sin el paso intermedio de un contrato todavía
  // borrador: si ya no quedan, se rechaza aquí mismo, no al firmar.
  if (item.quantity !== null && item.quantity <= 0) {
    throw conflict(`«${item.name}» ya no tiene existencias.`, 'out_of_stock')
  }

  const sortRow = await one<{ n: number }>(c.env.DB, `SELECT COUNT(*) AS n FROM contract_items WHERE contract_id = ?`, contract.id)
  const now = nowIso()
  // Lo agregado se suma al total y también al calendario (a la última
  // parcialidad), para que el plan siga sumando lo que debe. La existencia se
  // descuenta primero y el resto del batch sólo escribe si de verdad quedaba
  // una: dos tabletas agregando la última pieza a la vez ya no la venden dos
  // veces (ni un doble toque agrega el renglón dos veces sin existencia).
  const stocked = item.quantity !== null
  const results = await c.env.DB.batch([
    ...(stocked ? [stmt(c.env.DB, `UPDATE items SET quantity = quantity - 1, updated_at = ? WHERE id = ? AND quantity > 0`, now, item.id)] : []),
    stmt(c.env.DB, `INSERT INTO contract_items (contract_id, item_id, description, price_cents, line_kind, sort, added_at)
                    SELECT ?,?,?,?, 'accessory', ?, ? WHERE ${stocked ? 'changes() = 1' : '1'}`,
      contract.id, item.id, `${item.name} (${item.code})`, item.price_cents, (sortRow?.n ?? 0) + 1, now),
  ])
  const added = (results[results.length - 1]?.meta?.changes ?? 0) === 1
  if (!added) throw conflict(`«${item.name}» ya no tiene existencias.`, 'out_of_stock')

  await c.env.DB.batch([
    stmt(c.env.DB, `UPDATE contracts SET total_cents = total_cents + ?, list_total_cents = list_total_cents + ?, updated_at = ? WHERE id = ?`,
      item.price_cents, item.price_cents, now, contract.id),
    ...(await shiftScheduleStmts(c.env.DB, contract.id, item.price_cents)),
    auditStmt(c.env.DB, { session: s, entity: 'contract', entityId: contract.id, action: 'accessory_added', after: { item: item.code, description: `${item.name} (${item.code})`, price_cents: item.price_cents } }),
  ])
  // Un contrato liquidado vuelve a «activo»: ahora debe lo que se agregó.
  await recalculate(c.env.DB, contract.id)
  return c.json({ ok: true, total_cents: contract.total_cents + item.price_cents })
})

/**
 * Ajuste del valor del contrato: [+/−] y un monto, con el motivo obligatorio.
 * Lo pueden hacer la dueña y las vendedoras. El total nuevo no puede quedar
 * debajo de lo ya pagado (para devolver dinero primero se cancela un abono), y
 * el calendario se mueve con la misma regla que un accesorio agregado.
 */
app.post('/:folio/adjust', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  if (!['active', 'paid', 'delivered'].includes(contract.status)) {
    throw conflict('Sólo se puede ajustar el valor de un contrato ya firmado.')
  }
  const body = await readJson<{ delta_cents?: number; reason?: string }>(c)
  const delta = Math.trunc(Number(body.delta_cents))
  const reason = String(body.reason ?? '').trim()
  if (!Number.isFinite(delta) || delta === 0) throw badRequest('Escribe el monto del ajuste.')
  if (!reason) throw badRequest('Escribe por qué cambia el valor del contrato.')

  const after = contract.total_cents + delta
  if (after < 0) throw badRequest('El total del contrato no puede quedar en negativo.')
  const paid = await paidCents(c.env.DB, contract.id)
  if (after < paid) {
    throw conflict(`Ya pagó ${(paid / 100).toLocaleString('es-MX', { style: 'currency', currency: 'MXN' })}: el total no puede quedar debajo de eso. Si hay que devolver dinero, primero cancela el abono.`, 'below_paid')
  }

  const now = nowIso()
  await c.env.DB.batch([
    stmt(c.env.DB,
      `INSERT INTO contract_adjustments (contract_id, store_id, delta_cents, reason, total_before_cents, total_after_cents, created_by)
       VALUES (?,?,?,?,?,?,?)`,
      contract.id, s.store, delta, reason, contract.total_cents, after, s.userId),
    stmt(c.env.DB, `UPDATE contracts SET total_cents = ?, updated_at = ? WHERE id = ?`, after, now, contract.id),
    ...(await shiftScheduleStmts(c.env.DB, contract.id, delta)),
    auditStmt(c.env.DB, { session: s, entity: 'contract', entityId: contract.id, action: 'adjust', before: { total_cents: contract.total_cents }, after: { total_cents: after, delta_cents: delta, reason } }),
  ])
  await recalculate(c.env.DB, contract.id)
  return c.json(await contractDetail(c.env.DB, s.store, await loadContract(c.env.DB, s.store, contract.folio)))
})

/**
 * Quitar un accesorio del contrato: el total y el plan bajan lo que costaba y,
 * si es de existencia contada, la pieza regresa al inventario. No se puede si
 * el total quedaría debajo de lo ya pagado (primero se cancela un abono). El
 * vestido nunca se quita así.
 */
app.post('/:folio/accessories/:lineId{[0-9]+}/remove', async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  if (!['active', 'paid', 'delivered'].includes(contract.status)) {
    throw conflict('Sólo se pueden quitar accesorios de un contrato ya firmado.')
  }
  const line = await one<{ id: number; item_id: number | null; description: string; price_cents: number; line_kind: string; added_at: string | null }>(
    c.env.DB, `SELECT id, item_id, description, price_cents, line_kind, added_at FROM contract_items WHERE id = ? AND contract_id = ?`,
    Number(c.req.param('lineId')), contract.id)
  if (!line) throw notFound('Ese renglón no está en este contrato.')
  if (line.line_kind !== 'accessory') throw badRequest('Sólo se pueden quitar accesorios.')

  const after = contract.total_cents - line.price_cents
  const paid = await paidCents(c.env.DB, contract.id)
  if (after < paid) {
    throw conflict(`Ya pagó ${(paid / 100).toLocaleString('es-MX', { style: 'currency', currency: 'MXN' })}: sin este accesorio el total quedaría debajo. Primero cancela un abono.`, 'below_paid')
  }

  const now = nowIso()
  const item = line.item_id
    ? await one<{ quantity: number | null }>(c.env.DB, `SELECT quantity FROM items WHERE id = ?`, line.item_id)
    : null
  await c.env.DB.batch([
    stmt(c.env.DB, `DELETE FROM contract_items WHERE id = ?`, line.id),
    stmt(c.env.DB, `UPDATE contracts SET total_cents = total_cents - ?, list_total_cents = MAX(0, list_total_cents - ?), updated_at = ? WHERE id = ?`,
      line.price_cents, line.price_cents, now, contract.id),
    ...(await shiftScheduleStmts(c.env.DB, contract.id, -line.price_cents)),
    ...(item && item.quantity !== null && line.item_id
      ? [stmt(c.env.DB, `UPDATE items SET quantity = quantity + 1, updated_at = ? WHERE id = ?`, now, line.item_id)]
      : []),
    auditStmt(c.env.DB, {
      session: s, entity: 'contract', entityId: contract.id, action: 'accessory_removed',
      after: { description: line.description, price_cents: line.price_cents, added_later: line.added_at ? 1 : 0 },
    }),
  ])
  await recalculate(c.env.DB, contract.id)
  return c.json({ ok: true, total_cents: after })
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
    seq: i.seq, due_type: i.due_type, due_date: i.due_date, amount_cents: i.amount_cents,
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
    accessories: detail.lines.filter((l) => l.line_kind === 'accessory'),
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

/**
 * Traspaso: el saldo pagado se mueve a otro contrato. Se niega en cuanto el
 * vestido entró a costura. (La pantalla queda para el siguiente paso; aquí vive
 * la regla.)
 */
app.post('/:folio/transfer', requireOwner, async (c) => {
  const s = c.get('session')
  const contract = await loadContract(c.env.DB, s.store, c.req.param('folio'))
  const body = await readJson<{ to_folio?: string; expires_at?: string | null }>(c)

  const item = await one<{ id: number; status: string; tailoring_started_at: string | null }>(
    c.env.DB, `SELECT id, status, tailoring_started_at FROM items WHERE contract_id = ?`, contract.id)
  if (item && (item.tailoring_started_at !== null || ['tailoring', 'tailored', 'ready', 'sold'].includes(item.status))) {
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
    ...(item ? [stmt(c.env.DB, `UPDATE items SET status = 'available', contract_id = NULL, updated_at = ? WHERE id = ?`, now, item.id)] : []),
    ...(target ? [stmt(c.env.DB, `UPDATE contracts SET credit_applied_cents = credit_applied_cents + ?, updated_at = ? WHERE id = ?`, detail.ledger.paid_cents, now, target.id)] : []),
    auditStmt(c.env.DB, { session: s, entity: 'contract', entityId: contract.id, action: 'transfer', after: { credit_id: created.meta.last_row_id, to: target?.folio ?? null } }),
  ])
  return c.json({ credit_id: Number(created.meta.last_row_id), amount_cents: detail.ledger.paid_cents })
})

export default app
