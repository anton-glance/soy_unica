import { centsToMXN } from './money'
import { badRequest, conflict } from './errors'
import { isDate } from './dates'
import { MAX_PLAN_ROWS, planAmounts, planName, sortPlan, type PlanRow, type ScheduleRow } from '../../shared/plan'

/** Lo que manda la tableta: un renglón por pago, en pesos o en porcentaje. */
export interface PlanInput { rows?: unknown; discount_cents?: number }

/**
 * Revisa el plan que se armó para una clienta y lo deja listo para guardar.
 * Tiene que sumar exactamente el total: un plan corto dejaría dinero sin fecha.
 */
export function parsePlan(raw: unknown, totalCents: number): { schedule: ScheduleRow[]; name: string } {
  const input = Array.isArray(raw) ? raw as Partial<PlanRow>[] : []
  if (input.length === 0) {
    if (totalCents === 0) return { schedule: [], name: planName(0) }
    throw badRequest('Agrega al menos un pago al plan.')
  }
  if (input.length > MAX_PLAN_ROWS) throw badRequest(`Un plan puede llevar hasta ${MAX_PLAN_ROWS} pagos.`)

  const rows = input.map((r, i): PlanRow => {
    const at = `en el pago ${i + 1}`
    const pct = r?.pct === null || r?.pct === undefined ? null : Number(r.pct)
    const amount = Math.trunc(Number(r?.amount_cents ?? 0))
    if (pct !== null && !(pct > 0 && pct <= 100)) throw badRequest(`El porcentaje ${at} debe ir de 1 a 100.`)
    if (pct === null && !(Number.isFinite(amount) && amount > 0)) throw badRequest(`Falta el monto ${at}.`)
    if (r?.due_type === 'on_pickup') return { pct, amount_cents: amount, due_type: 'on_pickup', due_date: null }
    if (!isDate(r?.due_date)) throw badRequest(`Falta la fecha ${at}.`, 'date_required')
    return { pct, amount_cents: amount, due_type: 'fixed', due_date: r.due_date }
  })

  const { amounts, left_cents } = planAmounts(rows, totalCents)
  if (left_cents !== 0) {
    throw conflict(
      left_cents > 0
        ? `Al plan le faltan ${centsToMXN(left_cents)} para llegar al total de ${centsToMXN(totalCents)}.`
        : `El plan se pasa por ${centsToMXN(-left_cents)} del total de ${centsToMXN(totalCents)}.`,
      'plan_mismatch',
    )
  }
  const schedule = sortPlan(rows.map((r, i) => ({ ...r, amount_cents: amounts[i] as number }))).map((r, i) => ({ ...r, seq: i + 1 }))
  return { schedule, name: planName(schedule.length) }
}
