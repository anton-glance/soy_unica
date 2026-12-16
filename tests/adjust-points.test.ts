import { beforeAll, describe, expect, it } from 'vitest'
import { Kiosk } from './helpers/client'
import { signedContract } from './helpers/contract'

/**
 * La ficha de la clienta: ajustar el valor del contrato (+/−) con su motivo,
 * comentarios libres y puntos (1 punto = $1) que se suman, se restan y se usan
 * para pagar. Lo pueden hacer la dueña y las vendedoras.
 */

interface Detail {
  contract: { id: number; status: string; total_cents: number }
  customer: { id: number }
  ledger: { total_cents: number; paid_cents: number; balance_cents: number; coverage: { amount_cents: number }[] }
  adjustments: { delta_cents: number; reason: string; total_before_cents: number; total_after_cents: number }[]
  payments: { id: number; method: string; amount_cents: number; voided_at: string | null }[]
  points_balance: number
}

const seller = new Kiosk()
const owner = new Kiosk()
let folio = ''
let contractId = 0
const detail = () => seller.get<Detail>(`/api/contracts/${folio}`)
const scheduleSum = (d: Detail) => d.ledger.coverage.reduce((a, r) => a + r.amount_cents, 0)

beforeAll(async () => {
  await seller.login('mty', 'seller', '1111')
  await owner.login('mty', 'owner', '4242')
  ;({ folio, contractId } = await signedContract(seller, { name: 'Ajuste', apellido: 'Puntos', phone: '8110001301' }))
})

describe('ajustar el valor del contrato', () => {
  it('sin motivo no se aplica', async () => {
    const refusal = await seller.refusal(`/api/contracts/${folio}/adjust`, { delta_cents: 50000 })
    expect(refusal.status).toBe(400)
  })

  it('la vendedora suma: cambia el total, el plan sigue cuadrando y queda el motivo', async () => {
    const before = await detail()
    await seller.post(`/api/contracts/${folio}/adjust`, { delta_cents: 50000, reason: 'Mangas extra acordadas' })
    const after = await detail()
    expect(after.ledger.total_cents).toBe(before.ledger.total_cents + 50000)
    expect(scheduleSum(after)).toBe(after.ledger.total_cents)
    expect(after.adjustments[0]).toMatchObject({
      delta_cents: 50000, reason: 'Mangas extra acordadas',
      total_before_cents: before.ledger.total_cents, total_after_cents: after.ledger.total_cents,
    })
  })

  it('restar mueve el plan desde la última parcialidad y nunca la deja negativa', async () => {
    const before = await detail()
    await seller.post(`/api/contracts/${folio}/adjust`, { delta_cents: -20000, reason: 'Descuento autorizado' })
    const after = await detail()
    expect(after.ledger.total_cents).toBe(before.ledger.total_cents - 20000)
    expect(scheduleSum(after)).toBe(after.ledger.total_cents)
    expect(after.ledger.coverage.every((r) => r.amount_cents >= 0)).toBe(true)
  })

  it('no deja el total debajo de lo ya pagado', async () => {
    const fileId = await seller.upload('receipt', contractId)
    await seller.post('/api/payments', { folio, amount_cents: 100000, method: 'cash', file_ids: [fileId] })
    const d = await detail()
    const refusal = await seller.refusal(`/api/contracts/${folio}/adjust`, {
      delta_cents: -(d.ledger.total_cents - 50000), reason: 'demasiado',
    })
    expect(refusal.status).toBe(409)
  })
})

describe('comentarios e historial', () => {
  it('un comentario vacío no se guarda', async () => {
    expect((await seller.refusal(`/api/contracts/${folio}/comments`, { body: '   ' })).status).toBe(400)
  })

  it('el comentario guardado queda en el historial junto con lo demás del contrato', async () => {
    await seller.post(`/api/contracts/${folio}/comments`, { body: 'Prefiere WhatsApp por la tarde.' })
    const { timeline } = await seller.get<{ timeline: { kind: string; text: string; by: string | null }[] }>(`/api/contracts/${folio}`)
    expect(timeline[0]).toMatchObject({ kind: 'comment', text: 'Prefiere WhatsApp por la tarde.' })
    const kinds = new Set(timeline.map((e) => e.kind))
    for (const k of ['client', 'contract', 'document', 'payment', 'adjust']) expect(kinds).toContain(k)
    // El ajuste trae su motivo, y el pago dice cómo se pagó.
    expect(timeline.some((e) => e.kind === 'adjust' && e.text.includes('Mangas extra acordadas'))).toBe(true)
    expect(timeline.find((e) => e.kind === 'payment')?.text).toMatch(/recibido en efectivo/)
  })
})

describe('puntos', () => {
  let customerId = 0
  beforeAll(async () => { customerId = (await detail()).customer.id })

  it('sumar o restar pide el motivo', async () => {
    expect((await seller.refusal(`/api/points/${customerId}`, { points: 100 })).status).toBe(400)
  })

  it('se suman a mano con su comentario y quedan en el historial', async () => {
    const feed = await seller.post<{ balance: number; entries: { points: number; reason: string; kind: string }[] }>(
      `/api/points/${customerId}`, { points: 500, reason: 'Recomendó a su prima' })
    expect(feed.balance).toBe(500)
    expect(feed.entries[0]).toMatchObject({ points: 500, reason: 'Recomendó a su prima', kind: 'manual' })
  })

  it('no se pueden restar más de los que tiene', async () => {
    const refusal = await seller.refusal(`/api/points/${customerId}`, { points: -600, reason: 'error' })
    expect(refusal.status).toBe(409)
  })

  it('se usan para pagar sin foto, y cancelar ese pago los devuelve', async () => {
    const before = await detail()
    await seller.post('/api/payments', { folio, amount_cents: 30000, method: 'points' })
    const after = await detail()
    expect(after.points_balance).toBe(200)
    expect(after.ledger.paid_cents).toBe(before.ledger.paid_cents + 30000)
    const paid = after.payments.find((p) => p.method === 'points') as { id: number }

    // No alcanza: tiene 200.
    expect((await seller.refusal('/api/payments', { folio, amount_cents: 30000, method: 'points' })).status).toBe(409)

    await owner.post(`/api/payments/${paid.id}/void`, { reason: 'Se capturó por error' })
    const feed = await seller.get<{ balance: number; entries: { kind: string; points: number }[] }>(`/api/points/${customerId}`)
    expect(feed.balance).toBe(500)
    expect(feed.entries[0]).toMatchObject({ kind: 'payment_void', points: 300 })
  })

  it('otra sucursal no ve ni toca los puntos de esta clienta', async () => {
    const cdmx = new Kiosk()
    await cdmx.login('cdmx', 'owner', '4242')
    expect((await cdmx.refusal(`/api/points/${customerId}`, undefined, 'GET')).status).toBe(404)
  })
})
