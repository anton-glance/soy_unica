import { money, parseMoney } from '../lib/format'
import { todayLocal } from '../lib/period'
import { addMonths, daysBetween } from '../../shared/dates'
import { MAX_PLAN_ROWS, planAmounts, sortPlan, type PlanRow } from '../../shared/plan'

/** Un renglón mientras se teclea: el valor es texto hasta que se guarda. */
interface DraftRow {
  key: number
  unit: '$' | '%'
  value: string
  pickup: boolean
  date: string
}
export interface PlanDraft { rows: DraftRow[]; discount: string }

let nextKey = 1
const row = (over: Partial<DraftRow> = {}): DraftRow => ({ key: nextKey++, unit: '$', value: '', pickup: false, date: '', ...over })
const plain = (cents: number) => (cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2))

/** Un plan nuevo empieza con un solo pago, con la fecha de hoy. */
export const emptyPlan = (): PlanDraft => ({ rows: [row({ unit: '%', date: todayLocal() })], discount: '' })

/** El plan guardado, listo para cambiarse. */
export function planFrom(saved: readonly PlanRow[], discountCents: number): PlanDraft {
  if (saved.length === 0 && discountCents === 0) return emptyPlan()
  return {
    rows: saved.map((r) => row({
      unit: r.pct !== null ? '%' : '$',
      value: r.pct !== null ? String(r.pct) : plain(r.amount_cents),
      pickup: r.due_type === 'on_pickup',
      date: r.due_date ?? '',
    })),
    discount: discountCents > 0 ? plain(discountCents) : '',
  }
}

const numberOf = (r: DraftRow) => (r.unit === '%' ? Number(r.value.replace(',', '.')) || 0 : (parseMoney(r.value) ?? 0))

/** Lo tecleado convertido en plan, cuánto falta por repartir y qué lo detiene. */
export function readPlan(draft: PlanDraft, grossCents: number): {
  rows: PlanRow[]; amounts: number[]; left_cents: number; total_cents: number; discount_cents: number; problem: string | null
} {
  const discount = parseMoney(draft.discount) ?? 0
  const total = grossCents - discount
  const rows = draft.rows.map((r): PlanRow => ({
    pct: r.unit === '%' ? numberOf(r) : null,
    amount_cents: r.unit === '$' ? numberOf(r) : 0,
    due_type: r.pickup ? 'on_pickup' : 'fixed',
    due_date: r.pickup ? null : r.date || null,
  }))
  const { amounts, left_cents } = planAmounts(rows, total)
  const problem =
    total < 0 ? 'El descuento no puede ser mayor que el total.'
    : rows.some((r) => r.pct !== null && r.pct > 100) ? 'Un porcentaje no puede pasar de 100.'
    : rows.length === 0 && total > 0 ? 'Agrega al menos un pago.'
    : draft.rows.some((r) => numberOf(r) <= 0) ? 'Falta el monto de un pago.'
    : rows.some((r) => r.due_type === 'fixed' && !r.due_date) ? 'Falta la fecha de un pago.'
    : left_cents > 0 ? `Faltan ${money(left_cents)} por repartir.`
    : left_cents < 0 ? `El plan se pasa por ${money(-left_cents)}.`
    : null
  return { rows, amounts, left_cents, total_cents: total, discount_cents: discount, problem }
}

/**
 * El plan de pago de una clienta, pago por pago: en pesos o en porcentaje del
 * contrato, y su fecha. No hay plantillas. Se usa igual en la sesión de venta y
 * en la ficha de la clienta.
 */
export function PlanBuilder({ gross, draft, onChange, weddingDate, minDays = 0 }: {
  /** Total del contrato antes del descuento. */
  gross: number
  draft: PlanDraft
  onChange: (draft: PlanDraft) => void
  weddingDate: string | null
  minDays?: number
}) {
  const plan = readPlan(draft, gross)
  const set = (key: number, over: Partial<DraftRow>) =>
    onChange({ ...draft, rows: draft.rows.map((r) => (r.key === key ? { ...r, ...over } : r)) })

  const lastDate = sortPlan(plan.rows).filter((r) => r.due_date).at(-1)?.due_date ?? null
  // Sólo se avisa: el plan lo decide la tienda con su clienta.
  const late = weddingDate && lastDate && daysBetween(lastDate, weddingDate) < minDays
    ? lastDate > weddingDate
      ? 'Ojo: el último pago queda después de la boda.'
      : `Ojo: el último pago queda a menos de ${minDays} días de la boda.`
    : null

  /** Cambia entre $ y % sin perder lo que ya valía ese pago. */
  function toggleUnit(r: DraftRow, unit: '$' | '%', cents: number) {
    if (r.unit === unit) return
    const value = cents <= 0 || plan.total_cents <= 0 ? ''
      : unit === '$' ? plain(cents)
      : String(Number(((cents / plan.total_cents) * 100).toFixed(2)))
    set(r.key, { unit, value })
  }

  /** Lo que falta, en N pagos mensuales iguales; el último lleva el sobrante. */
  function splitRest(n: number) {
    const kept = draft.rows.filter((r) => numberOf(r) > 0)
    const left = readPlan({ ...draft, rows: kept }, gross).left_cents
    if (left <= 0) return
    const each = Math.floor(left / n / 100) * 100
    const from = sortPlan(readPlan({ ...draft, rows: kept }, gross).rows).filter((r) => r.due_date).at(-1)?.due_date ?? null
    onChange({
      ...draft,
      rows: [...kept, ...Array.from({ length: n }, (_, i) => row({
        value: plain(i === n - 1 ? left - each * (n - 1) : each),
        date: from ? addMonths(from, i + 1) : addMonths(todayLocal(), i),
      }))],
    })
  }

  return (
    <div className="plan">
      {draft.rows.map((r, i) => (
        <div key={r.key} className="plan__row" role="group" aria-label={`Pago ${i + 1}`}>
          <span className="plan__n">{i + 1}</span>
          <div className="plan__unit" role="group" aria-label="En pesos o en porcentaje">
            {(['$', '%'] as const).map((u) => (
              <button
                key={u} type="button" className="chip chip--sm" aria-pressed={r.unit === u}
                aria-label={u === '$' ? 'En pesos' : 'En porcentaje del contrato'}
                onClick={() => toggleUnit(r, u, plan.amounts[i] ?? 0)}
              >
                {u}
              </button>
            ))}
          </div>
          <div className="plan__amount">
            <input
              type="text" inputMode="decimal" className="money" autoComplete="off"
              aria-label={r.unit === '%' ? `Porcentaje del pago ${i + 1}` : `Monto del pago ${i + 1}`}
              placeholder={r.unit === '%' ? '50' : '5000'}
              value={r.value} onChange={(e) => set(r.key, { value: e.target.value })}
            />
            <span className="plan__calc mono">
              {r.unit === '%'
                ? `= ${money(plan.amounts[i] ?? 0)}`
                : plan.total_cents > 0 && numberOf(r) > 0 ? `= ${Number(((numberOf(r) / plan.total_cents) * 100).toFixed(1))}%` : ''}
            </span>
          </div>
          <div className="plan__when">
            {r.pickup
              ? <span className="plan__pickup">Al recoger el vestido</span>
              : <input type="date" aria-label={`Fecha del pago ${i + 1}`} value={r.date} onChange={(e) => set(r.key, { date: e.target.value })} />}
            <button type="button" className="btn-link btn-link--small" onClick={() => set(r.key, { pickup: !r.pickup })}>
              {r.pickup ? 'Poner fecha' : 'Al recoger'}
            </button>
          </div>
          <button
            type="button" className="btn-link btn-link--small" aria-label={`Quitar el pago ${i + 1}`}
            onClick={() => onChange({ ...draft, rows: draft.rows.filter((x) => x.key !== r.key) })}
          >
            Quitar
          </button>
        </div>
      ))}

      <div className="row plan__tools">
        <button
          type="button" className="btn-quiet" disabled={draft.rows.length >= MAX_PLAN_ROWS}
          onClick={() => onChange({ ...draft, rows: [...draft.rows, row({ unit: draft.rows.at(-1)?.unit ?? '$', date: lastDate ? addMonths(lastDate, 1) : todayLocal() })] })}
        >
          Agregar pago
        </button>
        {plan.left_cents > 0 && (
          <label className="plan__split">
            Dividir lo que falta en
            <select value="" onChange={(e) => { if (e.target.value) splitRest(Number(e.target.value)) }}>
              <option value="">…</option>
              {[1, 2, 3, 4, 5, 6, 8, 10, 12].map((n) => <option key={n} value={n}>{n === 1 ? '1 pago' : `${n} pagos mensuales`}</option>)}
            </select>
          </label>
        )}
      </div>

      <div className="plan__sum">
        <label>
          Descuento (opcional)
          <input
            type="text" inputMode="decimal" className="money" autoComplete="off"
            value={draft.discount} onChange={(e) => onChange({ ...draft, discount: e.target.value })}
          />
        </label>
        <p className="big-figure">Total: <span className="mono">{money(Math.max(0, plan.total_cents))}</span></p>
      </div>
      {plan.problem
        ? <p className="state late" role="status">{plan.problem}</p>
        : <p className="state" role="status">El plan suma el total.</p>}
      {late && <p className="state late">{late}</p>}
    </div>
  )
}
