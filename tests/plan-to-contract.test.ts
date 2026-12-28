import { beforeAll, describe, expect, it } from 'vitest'
import { Kiosk } from './helpers/client'

/**
 * El plan armado para la clienta tiene que llegar completo al contrato impreso.
 */

interface KioskItem { id: number; kind: string; acquisition: string; price_cents: number; name: string; code: string }
interface Installment { seq: number; due_type: string; due_date: string | null; amount_cents: number }

const tablet = new Kiosk()
let sessionId = 0
let folio = ''
let contractId = 0
let dress: KioskItem

beforeAll(async () => {
  await tablet.login('mty', 'seller', '1111')
  sessionId = (await tablet.post<{ id: number }>('/api/sessions', { device_label: 'Prueba del plan' })).id
  const { items } = await tablet.get<{ items: KioskItem[] }>(`/api/items/kiosk?session=${sessionId}`)
  // Un modelo por pedido: nunca se aparta, así que esta prueba no le quita
  // existencias a las demás.
  dress = items.find((i) => i.kind === 'dress' && i.acquisition === 'pedido') as KioskItem
  expect(dress).toBeDefined()

  const chosen = await tablet.post<{ contract_id: number; folio: string }>(
    `/api/sessions/${sessionId}/select`, { item_id: dress.id, pin: '1111' })
  folio = chosen.folio
  contractId = chosen.contract_id

  await tablet.post(`/api/sessions/${sessionId}/bride`, {
    name: 'Paulina', apellido: 'Treviño', phone: '8115556677', wedding_date: '2027-09-04',
  })
  await tablet.post(`/api/sessions/${sessionId}/sheet-printed`)
  await tablet.upload('measurement_sheet', contractId)
  await tablet.post(`/api/sessions/${sessionId}/sheet-signed`)
})

describe('del plan armado al contrato impreso', () => {
  it('un plan que no suma el total, sin fecha o sin pagos se rechaza', async () => {
    const terms = (rows: unknown[]) => tablet.refusal(`/api/sessions/${sessionId}/terms`, { rows })
    expect((await terms([])).status).toBe(400)
    expect((await terms([{ pct: 100, due_type: 'fixed' }])).status).toBe(400)
    const short = await terms([{ pct: 50, due_type: 'fixed', due_date: '2027-02-01' }])
    expect(short.status).toBe(409)
    expect(short.error).toMatch(/faltan/)
    expect((await terms([{ pct: 120, due_type: 'on_pickup' }])).status).toBeGreaterThanOrEqual(400)
  })

  it('mezcla pesos y porcentaje, sin descuentos, y adelanta la sesión', async () => {
    const total = dress.price_cents
    const terms = await tablet.post<{ total_cents: number; schedule: Installment[] }>(`/api/sessions/${sessionId}/terms`, {
      // Una tableta sin actualizar todavía podría mandarlo: no cuenta.
      discount_cents: 100_000,
      rows: [
        { pct: 50, due_type: 'fixed', due_date: '2027-02-01' },
        { amount_cents: 300_000, due_type: 'fixed', due_date: '2027-03-01' },
        { amount_cents: total - Math.round(total / 2) - 300_000, due_type: 'on_pickup' },
      ],
    })
    expect(terms.total_cents).toBe(total)
    expect(terms.schedule).toHaveLength(3)
    expect(terms.schedule.reduce((a, r) => a + r.amount_cents, 0)).toBe(terms.total_cents)

    const state = await tablet.get<{ session: { stage: string } }>(`/api/sessions/${sessionId}`)
    expect(state.session.stage).toBe('terms')
  })

  it('el contrato impreso trae el plan, el vestido y el calendario completo', async () => {
    await tablet.post(`/api/sessions/${sessionId}/contract-printed`)

    const print = await tablet.get<{
      contract: { folio: string; plan_name: string | null; total_cents: number }
      installments: Installment[]
      contract_body: string
    }>(`/api/contracts/${folio}/print`)

    expect(print.contract.folio).toBe(folio)
    expect(print.installments.length).toBeGreaterThan(0)

    // El cuerpo es la plantilla real con los marcadores ya resueltos: nada de
    // «{{...}}» puede llegar al papel.
    expect(print.contract_body).not.toMatch(/\{\{/)
    expect(print.contract_body).toContain('Paulina')
    expect(print.contract_body).toContain(dress.name)
    // El plan completo va dentro del texto: porcentaje, monto y fechas.
    expect(print.contract_body).toMatch(/Plan de pago pactado:.*50%.*\$3,000.*recoger/s)

    const state = await tablet.get<{ session: { stage: string } }>(`/api/sessions/${sessionId}`)
    expect(state.session.stage).toBe('contract_printed')
  })
})
