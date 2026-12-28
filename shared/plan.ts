/**
 * El plan de pago de cada clienta: los pagos que se pactaron con ella, uno por
 * uno, cada uno en pesos o en porcentaje del contrato y con su fecha. No hay
 * plantillas. La misma cuenta corre en la tableta (mientras se arma) y en el
 * Worker (al guardar), para que nunca digan cosas distintas.
 */

export interface PlanRow {
  /** Porcentaje del contrato; null si el pago se pactó en pesos. */
  pct: number | null
  /** Pesos, en centavos. Si hay `pct`, se calcula. */
  amount_cents: number
  due_type: 'fixed' | 'on_pickup'
  due_date: string | null
}

export interface ScheduleRow extends PlanRow { seq: number }

export const MAX_PLAN_ROWS = 60

export function pctCents(totalCents: number, pct: number): number {
  return Math.round((totalCents * pct) / 100)
}

/**
 * Los montos de cada renglón. Redondear porcentajes puede dejar un centavo de
 * más o de menos: ese lo absorbe el último renglón en porcentaje. Cualquier
 * diferencia mayor NO se esconde: sale en `left_cents`.
 */
export function planAmounts(rows: readonly Pick<PlanRow, 'pct' | 'amount_cents'>[], totalCents: number): { amounts: number[]; left_cents: number } {
  const amounts = rows.map((r) => (r.pct !== null ? pctCents(totalCents, r.pct) : r.amount_cents))
  let left = totalCents - amounts.reduce((a, b) => a + b, 0)
  const last = rows.map((r) => r.pct !== null).lastIndexOf(true)
  if (left !== 0 && last >= 0 && Math.abs(left) < rows.length) {
    amounts[last] = (amounts[last] as number) + left
    left = 0
  }
  return { amounts, left_cents: left }
}

/** En orden de fecha; lo que se paga al recoger va al final. */
export function sortPlan<T extends Pick<PlanRow, 'due_type' | 'due_date'>>(rows: readonly T[]): T[] {
  return rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => (a.row.due_date ?? '9999').localeCompare(b.row.due_date ?? '9999') || a.i - b.i)
    .map(({ row }) => row)
}

/**
 * El porcentaje con el que un pago se puede mostrar, o null si ya no lo es: al
 * cambiar el total, el último pago absorbe la diferencia y deja de ser «30%».
 */
export function shownPct(row: Pick<PlanRow, 'pct' | 'amount_cents'>, totalCents: number, rowCount: number): number | null {
  if (row.pct === null) return null
  return Math.abs(pctCents(totalCents, row.pct) - row.amount_cents) < Math.max(2, rowCount) ? row.pct : null
}

export function planName(rowCount: number): string {
  return rowCount === 0 ? 'Sin pagos' : rowCount === 1 ? '1 pago' : `${rowCount} pagos`
}

export interface RebalanceRow {
  id: number
  pct: number | null
  amount_cents: number
  applied_cents: number
}

/**
 * El total cambió: qué monto le toca ahora a cada pago (en orden de `seq`).
 *
 *   · un pago ya cubierto no se mueve;
 *   · los que van en porcentaje se recalculan sobre el total nuevo;
 *   · lo que falte o sobre se lo lleva el último, y si restar lo dejara debajo
 *     de lo que ya se le pagó, sigue con el anterior.
 */
export function rebalance(rows: readonly RebalanceRow[], totalCents: number): number[] {
  const out = rows.map((r) => {
    const covered = r.applied_cents >= r.amount_cents
    return covered || r.pct === null ? r.amount_cents : Math.max(r.applied_cents, pctCents(totalCents, r.pct))
  })
  let diff = totalCents - out.reduce((a, b) => a + b, 0)
  if (diff > 0 && out.length > 0) out[out.length - 1] = (out[out.length - 1] as number) + diff
  for (let i = out.length - 1; i >= 0 && diff < 0; i--) {
    const take = Math.min((out[i] as number) - (rows[i] as RebalanceRow).applied_cents, -diff)
    if (take <= 0) continue
    out[i] = (out[i] as number) - take
    diff += take
  }
  return out
}
