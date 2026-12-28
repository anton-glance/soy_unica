import { all, one, stmt } from './db'
import { auditStmt } from './audit'
import { conflict } from './errors'
import { sellOneStmt } from './lines'
import type { Session } from './env'

interface Signable { id: number; folio: string; customer_id: number | null; total_cents: number; plan_name: string | null }

/**
 * Lo que hace falta para firmar en la sesión de venta: la foto del contrato firmado y un plan que sume el total.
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
