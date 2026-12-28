import { describe, expect, it } from 'vitest'
import { TRANSITIONS, canTransition, hotelCharge, progressProblem, type ItemAction, type ItemLike, type ItemStatus } from '../worker/lib/items'

const item = (over: Partial<ItemLike> = {}): ItemLike => ({
  status: 'available', acquisition: 'unidad', ...over,
})

const ALL_STATUSES: ItemStatus[] = ['available', 'watching', 'retired']
const ALL_ACTIONS = Object.keys(TRANSITIONS) as ItemAction[]

describe('tabla de transiciones del inventario', () => {
  it('sólo permite lo que está en la tabla, desde cualquier estado', () => {
    for (const action of ALL_ACTIONS) {
      for (const status of ALL_STATUSES) {
        const verdict = canTransition(item({ status }), action)
        expect(verdict.ok).toBe(TRANSITIONS[action].from.includes(status))
      }
    }
  })

  it('los modelos por pedido nunca se apartan ni cambian de estado', () => {
    for (const action of ALL_ACTIONS) {
      const verdict = canTransition(item({ acquisition: 'pedido' }), action)
      expect(verdict.ok).toBe(false)
      if (!verdict.ok) expect(verdict.message).toMatch(/por pedido/)
    }
  })

  it('explica en español a qué estado no se puede pasar', () => {
    const verdict = canTransition(item({ status: 'retired' }), 'hold')
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.message).toBe('No se puede pasar de «Retirado» a «Viendo ahora».')
  })
})

describe('el avance del vestido vive en el contrato', () => {
  const none = { status: 'active', tailoring_started_at: null, tailoring_done_at: null, ready_notified_at: null, delivered_at: null }

  it('va en orden: costura, aviso y entrega', () => {
    expect(progressProblem(none, 'tailoring/start', 100)).toBeNull()
    expect(progressProblem(none, 'deliver', 0)).not.toBeNull()
    const sewn = { ...none, tailoring_started_at: '2026-09-01', tailoring_done_at: '2026-09-10' }
    expect(progressProblem(sewn, 'notify-ready', 0)).toBeNull()
  })

  it('no se entrega con saldo pendiente', () => {
    const ready = { ...none, tailoring_started_at: 'a', tailoring_done_at: 'b', ready_notified_at: 'c' }
    expect(progressProblem(ready, 'deliver', 100)).not.toBeNull()
    expect(progressProblem(ready, 'deliver', 0)).toBeNull()
  })
})

describe('hotel de vestido', () => {
  it('no cobra nada mientras no se le avise a la novia', () => {
    expect(hotelCharge(null, '2026-09-30', 10, 3000)).toEqual({ days_charged: 0, amount_cents: 0 })
  })

  it('no cobra dentro de los días de gracia', () => {
    expect(hotelCharge('2026-09-01T00:00:00Z', '2026-09-11', 10, 3000).amount_cents).toBe(0)
  })

  it('cobra por día una vez pasada la ventana libre', () => {
    expect(hotelCharge('2026-09-01T00:00:00Z', '2026-09-16', 10, 3000)).toEqual({ days_charged: 5, amount_cents: 15_000 })
  })
})
