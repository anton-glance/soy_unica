import { beforeAll, describe, expect, it } from 'vitest'
import { Kiosk, sql } from './helpers/client'
import { PLAN_40_30_30 } from './helpers/contract'

/**
 * El plan de pago lleva fechas escritas por la tienda, así que el papel y la
 * base dicen lo mismo aunque se firme otro día. Cambiarlo después de imprimir
 * regresa la sesión al paso de imprimir: el papel anterior ya no vale.
 */

interface KioskItem { id: number; kind: string; acquisition: string; name: string; code: string }
interface Installment { seq: number; due_type: string; due_date: string | null; amount_cents: number }

const tablet = new Kiosk()
let sessionId = 0
let folio = ''
let contractId = 0

const today = new Date().toISOString().slice(0, 10)

/** Las parcialidades tal como quedaron guardadas. */
const stored = () =>
  tablet.get<{ installments: Installment[] }>(`/api/contracts/${folio}`).then((r) => r.installments)

/** Las parcialidades tal como salen en la hoja que se imprime. */
const printed = () =>
  tablet.get<{ installments: Installment[] }>(`/api/contracts/${folio}/print`).then((r) => r.installments)

beforeAll(async () => {
  await tablet.login('mty', 'seller', '1111')
  sessionId = (await tablet.post<{ id: number }>('/api/sessions', { device_label: 'Calendario' })).id
  const { items } = await tablet.get<{ items: KioskItem[] }>(`/api/items/kiosk?session=${sessionId}`)
  // Un modelo por pedido: no le quita existencias a las demás pruebas.
  const dress = items.find((i) => i.kind === 'dress' && i.acquisition === 'pedido') as KioskItem

  const chosen = await tablet.post<{ contract_id: number; folio: string }>(
    `/api/sessions/${sessionId}/select`, { item_id: dress.id, pin: '1111' })
  folio = chosen.folio
  contractId = chosen.contract_id

  await tablet.post(`/api/sessions/${sessionId}/bride`, {
    name: 'Ximena', apellido: 'Cantú', phone: '8119998877', wedding_date: '2027-11-20',
  })
  await tablet.post(`/api/sessions/${sessionId}/sheet-printed`)
  await tablet.upload('measurement_sheet', contractId)
  await tablet.post(`/api/sessions/${sessionId}/sheet-signed`)
})

describe('el plan se guarda como se armó', () => {
  it('guardar el plan lo escribe y lo sella con el día de hoy', async () => {
    const terms = await tablet.post<{ schedule: Installment[]; schedule_generated_on: string }>(
      `/api/sessions/${sessionId}/terms`, { rows: PLAN_40_30_30 })
    expect(terms.schedule_generated_on).toBe(today)
    expect(terms.schedule.map((r) => r.due_date)).toEqual(PLAN_40_30_30.map((r) => r.due_date))

    // Lo guardado es exactamente lo ofrecido.
    expect(await stored()).toEqual(terms.schedule.map((r) => expect.objectContaining({
      seq: r.seq, due_type: r.due_type, due_date: r.due_date, amount_cents: r.amount_cents,
    })))
  })

  it('el contrato se imprime con esas mismas fechas', async () => {
    await tablet.post(`/api/sessions/${sessionId}/contract-printed`)
    const onPaper = await printed()
    const inDb = await stored()
    expect(onPaper.map((r) => [r.seq, r.due_type, r.due_date, r.amount_cents]))
      .toEqual(inDb.map((r) => [r.seq, r.due_type, r.due_date, r.amount_cents]))
  })
})

describe('después de imprimir', () => {
  it('cambiar el plan obliga a volver a imprimir', async () => {
    await tablet.post(`/api/sessions/${sessionId}/terms`, { rows: [{ pct: 100, due_type: 'on_pickup' }] })
    const state = await tablet.get<{ session: { stage: string } }>(`/api/sessions/${sessionId}`)
    expect(state.session.stage).toBe('terms')
    await tablet.post(`/api/sessions/${sessionId}/contract-printed`)
  })

  it('firmar un día después se puede, y guarda lo mismo que salió impreso', async () => {
    await tablet.upload('contract', contractId)
    await sql(`UPDATE contracts SET schedule_generated_on = date(schedule_generated_on, '-1 day') WHERE id = ${contractId}`)
    const onPaper = await printed()
    const signed = await tablet.post<{ status: string }>(`/api/sessions/${sessionId}/sign`)
    expect(signed.status).toBe('active')

    const inDb = await stored()
    expect(inDb.map((r) => [r.seq, r.due_type, r.due_date, r.amount_cents]))
      .toEqual(onPaper.map((r) => [r.seq, r.due_type, r.due_date, r.amount_cents]))
  })
})
