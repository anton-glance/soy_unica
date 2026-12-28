import { all, one, stmt } from './db'
import { notFound } from './errors'
import { nowIso, todayISO } from './dates'
import { balanceOf, buildLedger, type InstallmentRow, type PaymentRow } from './payments'
import { rebalance, type ScheduleRow } from '../../shared/plan'

/**
 * El total de un contrato cambió —un renglón que se agrega, se edita o se
 * quita, un descuento, un ajuste de valor—: el calendario tiene que seguir
 * sumando el total. La regla está en `rebalance` (shared/plan.ts), la misma
 * para todos los casos.
 *
 * Un contrato sin calendario (histórico importado) no tiene parcialidades que
 * mover: ahí el saldo sigue siendo total − pagos, como siempre.
 */
export async function rescheduleStmts(db: D1Database, contractId: number, newTotalCents: number): Promise<D1PreparedStatement[]> {
  const installments = await all<InstallmentRow & { pct: number | null }>(
    db, `SELECT id, seq, due_type, due_date, amount_cents, pct FROM installments WHERE contract_id = ? ORDER BY seq`, contractId)
  if (installments.length === 0) return []
  const payments = await all<PaymentRow>(
    db, `SELECT id, paid_at, amount_cents, installment_id, voided_at FROM payments WHERE contract_id = ?`, contractId)
  const { coverage } = buildLedger(newTotalCents, installments, payments, todayISO())
  const rows = installments.map((i, n) => ({
    id: i.id, pct: i.pct, amount_cents: i.amount_cents, applied_cents: coverage[n]?.applied_cents ?? 0,
  }))
  return rebalance(rows, newTotalCents).flatMap((amount, n) => {
    const row = rows[n] as (typeof rows)[number]
    return amount === row.amount_cents ? [] : [stmt(db, `UPDATE installments SET amount_cents = ? WHERE id = ?`, amount, row.id)]
  })
}

/**
 * Cambia el plan completo. Los pagos ya hechos no se tocan: sólo se sueltan de
 * la parcialidad a la que apuntaban y se vuelven a acomodar sobre el plan nuevo.
 */
export function replacePlanStmts(db: D1Database, contractId: number, schedule: readonly ScheduleRow[]): D1PreparedStatement[] {
  return [
    stmt(db, `UPDATE payments SET installment_id = NULL WHERE contract_id = ?`, contractId),
    stmt(db, `DELETE FROM installments WHERE contract_id = ?`, contractId),
    ...schedule.map((r) => stmt(db,
      `INSERT INTO installments (contract_id, seq, due_type, due_date, amount_cents, pct) VALUES (?,?,?,?,?,?)`,
      contractId, r.seq, r.due_type, r.due_date, r.amount_cents, r.pct)),
  ]
}

/**
 * El saldo es siempre `total − suma de pagos no cancelados`. De ahí se deriva
 * el estado del contrato (activo ↔ liquidado). Se llama después de todo lo que
 * mueve dinero: un abono, su cancelación, un renglón que cambia o un ajuste.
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

  // Una ficha todavía sin nada que cobrar no está liquidada: sigue activa.
  const settled = contract.total_cents > 0 && balance <= 0
  if (contract.status === 'active' && settled) {
    await stmt(db, `UPDATE contracts SET status = 'paid', updated_at = ? WHERE id = ? AND status = 'active'`, nowIso(), contractId).run()
  } else if (contract.status === 'paid' && !settled) {
    await stmt(db, `UPDATE contracts SET status = 'active', updated_at = ? WHERE id = ? AND status = 'paid'`, nowIso(), contractId).run()
  }

  return ledger
}

/** Lo pagado en vivo (sin cancelados) de un contrato. */
export async function paidCents(db: D1Database, contractId: number): Promise<number> {
  const row = await one<{ n: number }>(
    db, `SELECT IFNULL(SUM(amount_cents), 0) AS n FROM payments WHERE contract_id = ? AND voided_at IS NULL`, contractId)
  return row?.n ?? 0
}
