import { all, one, stmt } from './db'
import { auditStmt } from './audit'
import { conflict } from './errors'
import { sellOneStmt } from './lines'
import type { Session } from './env'

interface Signable { id: number; folio: string; customer_id: number | null; total_cents: number; plan_name: string | null }

/**
 * Lo que hace falta para firmar, venga de la sesión de venta o de la ficha de
 * la clienta: la foto del contrato firmado y un plan que sume el total.
 */
export async function assertSignable(db: D1Database, contract: Signable): Promise<void> {
  const photo = await one<{ id: string }>(db, `SELECT id FROM files WHERE contract_id = ? AND kind = 'contract' LIMIT 1`, contract.id)
  if (!photo) throw conflict('Falta la foto del contrato firmado. Tómala antes de activar el contrato.')
  const plan = await one<{ n: number }>(db, `SELECT IFNULL(SUM(amount_cents), 0) AS n FROM installments WHERE contract_id = ?`, contract.id)
  if (!contract.plan_name || plan?.n !== contract.total_cents) throw conflict('Falta armar el plan de pago.')
}

/**
 * Vender descuenta uno de cada cosa del inventario, haya o no haya: la cantidad
 * puede quedar en negativo y se corrige a mano. Va antes de activar el contrato
 * y sólo si sigue en borrador: un doble toque no descuenta dos veces.
 */
export async function activateStmts(db: D1Database, session: Session, contract: Signable, now: string): Promise<D1PreparedStatement[]> {
  const sold = await all<{ item_id: number }>(
    db, `SELECT item_id FROM contract_items WHERE contract_id = ? AND item_id IS NOT NULL`, contract.id)
  return [
    ...sold.map((l) => sellOneStmt(db, l.item_id, now, contract.id)),
    stmt(db, `UPDATE contracts SET status = 'active', signed_at = ?, signed_total_cents = total_cents, updated_at = ? WHERE id = ? AND status = 'draft'`,
      now, now, contract.id),
    auditStmt(db, { session, entity: 'contract', entityId: contract.id, action: 'active', before: { status: 'draft' }, after: { status: 'active', folio: contract.folio } }),
  ]
}

/**
 * Los reportes cuentan las ventas por sesión. Una venta hecha desde la ficha no
 * pasó por ninguna, así que deja la suya, ya cerrada y ganada, en el mismo lote
 * que la activa. Va antes que `activateStmts`: sólo se escribe si el contrato
 * sigue en borrador y todavía no tiene sesión.
 */
export function recordCardSaleStmts(db: D1Database, session: Session, contract: Signable, now: string): D1PreparedStatement[] {
  const its = `(SELECT id FROM kiosk_sessions WHERE contract_id = ${Number(contract.id)})`
  return [
    stmt(db,
      `INSERT INTO kiosk_sessions (store_id, device_label, opened_by, opened_at, stage, closed_at_stage, closed_at, outcome, reason, customer_id, contract_id)
       SELECT ?, 'Ficha de la clienta', ?, ?, 'closed', 'signed', ?, 'won', 'Contrato firmado y activado', customer_id, id
         FROM contracts WHERE id = ? AND status = 'draft' AND NOT EXISTS (SELECT 1 FROM kiosk_sessions k WHERE k.contract_id = contracts.id)`,
      session.store, session.userId, now, now, contract.id),
    stmt(db, `INSERT INTO session_events (session_id, stage, detail) SELECT ${its}, 'signed', ? FROM contracts WHERE id = ? AND status = 'draft'`,
      `${contract.folio} · desde la ficha`, contract.id),
    stmt(db,
      `INSERT OR IGNORE INTO session_selections (session_id, item_id, line_kind)
       SELECT ${its}, item_id, line_kind FROM contract_items WHERE contract_id = ? AND item_id IS NOT NULL ORDER BY sort`, contract.id),
  ]
}
