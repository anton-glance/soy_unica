import { describe, expect, it } from 'vitest'
import { addMonths, daysBetween } from '../shared/dates'
import { planAmounts, rebalance, shownPct, sortPlan } from '../shared/plan'

describe('montos del plan', () => {
  it('los porcentajes se reparten sin perder un centavo', () => {
    const rows = [33.33, 33.33, 33.34].map((pct) => ({ pct, amount_cents: 0 }))
    const { amounts, left_cents } = planAmounts(rows, 1_000_001)
    expect(amounts.reduce((a, b) => a + b, 0)).toBe(1_000_001)
    expect(left_cents).toBe(0)
  })

  it('mezcla pesos y porcentaje y dice cuánto falta o sobra', () => {
    const half = { pct: 50, amount_cents: 0 }
    expect(planAmounts([half, { pct: null, amount_cents: 30_000 }], 100_000)).toEqual({ amounts: [50_000, 30_000], left_cents: 20_000 })
    expect(planAmounts([half, { pct: null, amount_cents: 60_000 }], 100_000).left_cents).toBe(-10_000)
  })

  it('no disimula un hueco de verdad como si fuera redondeo', () => {
    expect(planAmounts([{ pct: 99, amount_cents: 0 }], 1_000_000).left_cents).toBe(10_000)
  })

  it('los pagos van por fecha y «al recoger» al final', () => {
    const rows = [
      { due_type: 'on_pickup' as const, due_date: null },
      { due_type: 'fixed' as const, due_date: '2027-05-01' },
      { due_type: 'fixed' as const, due_date: '2027-02-01' },
    ]
    expect(sortPlan(rows).map((r) => r.due_date)).toEqual(['2027-02-01', '2027-05-01', null])
  })

  it('el porcentaje deja de mostrarse cuando ya no es cierto', () => {
    expect(shownPct({ pct: 50, amount_cents: 50_000 }, 100_000, 2)).toBe(50)
    expect(shownPct({ pct: 50, amount_cents: 50_000 }, 150_000, 2)).toBeNull()
    expect(shownPct({ pct: null, amount_cents: 50_000 }, 100_000, 2)).toBeNull()
  })
})

describe('al cambiar el total', () => {
  const rows = [
    { id: 1, pct: null, amount_cents: 40_000, applied_cents: 0 },
    { id: 2, pct: null, amount_cents: 60_000, applied_cents: 0 },
  ]
  it('el plan sigue sumando el total y nunca queda negativo', () => {
    for (const total of [0, 10_000, 50_000, 100_000, 130_000]) {
      const out = rebalance(rows, total)
      expect(out.reduce((a, b) => a + b, 0)).toBe(total)
      expect(out.every((n) => n >= 0)).toBe(true)
    }
  })

  it('un pago ya cubierto no se mueve y los porcentajes se recalculan', () => {
    const plan = [
      { id: 1, pct: 40, amount_cents: 40_000, applied_cents: 40_000 },
      { id: 2, pct: 30, amount_cents: 30_000, applied_cents: 0 },
      { id: 3, pct: 30, amount_cents: 30_000, applied_cents: 0 },
    ]
    expect(rebalance(plan, 200_000)).toEqual([40_000, 60_000, 100_000])
  })
})

describe('fechas', () => {
  it('sumar meses no se brinca al mes siguiente en fin de mes', () => {
    expect(addMonths('2027-01-31', 1)).toBe('2027-02-28')
    expect(addMonths('2026-12-15', 2)).toBe('2027-02-15')
  })
  it('días entre dos fechas', () => {
    expect(daysBetween('2027-02-27', '2027-03-02')).toBe(3)
  })
})
