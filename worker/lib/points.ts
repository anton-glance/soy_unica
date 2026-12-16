import { one } from './db'

/**
 * Puntos de la clienta: 1 punto = $1 MXN. Se suman y se restan a mano, cada
 * vez con su comentario, y se pueden usar para pagar. No vencen. El saldo es
 * la suma de sus movimientos; nunca se guarda aparte.
 */
export async function pointsBalance(db: D1Database, customerId: number): Promise<number> {
  const row = await one<{ n: number }>(db, `SELECT IFNULL(SUM(points), 0) AS n FROM customer_points WHERE customer_id = ?`, customerId)
  return row?.n ?? 0
}
