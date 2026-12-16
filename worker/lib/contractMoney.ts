import { all, one, stmt } from './db'
import { notFound } from './errors'
import { nowIso, todayISO } from './dates'
import { balanceOf, buildLedger, type InstallmentRow, type PaymentRow } from './payments'
import { refreshReadiness } from '../routes/items'

/**
 * Cuando el total de un contrato ya firmado cambia —un accesorio que se agrega
 * después, o un ajuste +/− de valor—, el calendario tiene que seguir sumando
 * el total. Antes sólo se movía `total_cents`: el plan se quedaba corto, y en
 * cuanto se cubrían las parcialidades ya no había «siguiente pago» aunque
 * todavía se debiera dinero.
 *
 * Regla, la misma para los dos casos:
 *   · lo que se suma va a la última parcialidad (lo que se agrega se paga al
 *     final, no adelanta los pagos ya pactados);
 *   · lo que se resta sale de la última hacia atrás, sin dejar ninguna en
 *     negativo.
 *
 * Un contrato sin calendario (histórico importado) no tiene parcialidades que
 * mover: ahí el saldo sigue siendo total − pagos, como siempre.
 */
export async function shiftScheduleStmts(db: D1Database, contractId: number, deltaCents: number): Promise<D1PreparedStatement[]> {
  if (deltaCents === 0) return []
  const rows = await all<{ id: number; seq: number; amount_cents: number }>(
    db, `SELECT id, seq, amount_cents FROM installments WHERE contract_id = ? ORDER BY seq DESC`, contractId)
  if (rows.length === 0) return []

  if (deltaCents > 0) {
    const last = rows[0] as { id: number; amount_cents: number }
    return [stmt(db, `UPDATE installments SET amount_cents = amount_cents + ? WHERE id = ?`, deltaCents, last.id)]
  }

  let remaining = -deltaCents
  const out: D1PreparedStatement[] = []
  for (const row of rows) {
    if (remaining <= 0) break
    const take = Math.min(row.amount_cents, remaining)
    if (take > 0) out.push(stmt(db, `UPDATE installments SET amount_cents = amount_cents - ? WHERE id = ?`, take, row.id))
    remaining -= take
  }
  return out
}

/**
 * El saldo es siempre `total − suma de pagos no cancelados`. De ahí se derivan
 * el estado del contrato (activo ↔ liquidado) y si el vestido está listo.
 * Se llama después de todo lo que mueve dinero: un abono, su cancelación, un
 * accesorio agregado o un ajuste de valor.
 */
export async function recalculate(db: D1Database, contractId: number) {
  const contract = await one<{ id: number; total_cents: number; status: string }>(
    db, `SELECT id, total_cents, status FROM contracts WHERE id = ?`, contractId)
  if (!contract) throw notFound('No se encontró el contrato.')

  const installments = await all<InstallmentRow>(
    db, `SELECT id, seq, due_type, due_date, amount_cents FROM installments WHERE contract_id = ? ORDER BY seq`, contractId)
  const payments = await all<PaymentRow>(
    db, `SELECT id, paid_at, amount_cents, installment_id, voided_at FROM payments WHERE contract_id = ?`, contractId)

  const ledger = buildLedger(contract.total_cents, installments, payments, todayISO())
  const balance = balanceOf(contract.total_cents, payments)

  if (contract.status === 'active' && balance <= 0) {
    await stmt(db, `UPDATE contracts SET status = 'paid', updated_at = ? WHERE id = ? AND status = 'active'`, nowIso(), contractId).run()
  } else if (contract.status === 'paid' && balance > 0) {
    await stmt(db, `UPDATE contracts SET status = 'active', updated_at = ? WHERE id = ? AND status = 'paid'`, nowIso(), contractId).run()
  }

  const item = await one<{ id: number }>(db, `SELECT id FROM items WHERE contract_id = ?`, contractId)
  if (item) await refreshReadiness(db, item.id)
  return ledger
}

/** Lo pagado en vivo (sin cancelados) de un contrato. */
export async function paidCents(db: D1Database, contractId: number): Promise<number> {
  const row = await one<{ n: number }>(
    db, `SELECT IFNULL(SUM(amount_cents), 0) AS n FROM payments WHERE contract_id = ? AND voided_at IS NULL`, contractId)
  return row?.n ?? 0
}
