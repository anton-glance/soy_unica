import { beforeAll, describe, expect, it } from 'vitest'
import { Kiosk, sql } from './helpers/client'
import { signedContract } from './helpers/contract'

/**
 * La ficha de la clienta se arma con lo que cada una necesita: envío, ajustes,
 * otros conceptos, su propio plan, su estado, sus datos y sus documentos. Todo
 * lo puede hacer la vendedora.
 */

interface Line { id: number; description: string; price_cents: number; line_kind: string; note: string | null; files: string[] }
interface Detail {
  contract: { id: number; total_cents: number; discount_cents: number }
  customer: { id: number; name: string; phone: string; wedding_date: string | null; status_id: number | null }
  lines: Line[]
  ledger: { total_cents: number; paid_cents: number; coverage: { amount_cents: number; due_date: string | null }[] }
  documents: { id: string; label: string | null }[]
  timeline: { kind: string; text: string }[]
  progress: { action: string; at: string | null; problem: string | null }[]
}
interface Status { id: number; name: string; clients: number }

const seller = new Kiosk()
const owner = new Kiosk()
let folio = ''
let contractId = 0
const detail = () => seller.get<Detail>(`/api/contracts/${folio}`)
const planSum = (d: Detail) => d.ledger.coverage.reduce((a, r) => a + r.amount_cents, 0)

beforeAll(async () => {
  await seller.login('mty', 'seller', '1111')
  await owner.login('mty', 'owner', '4242')
  ;({ folio, contractId } = await signedContract(seller, { name: 'Ficha', apellido: 'Libre', phone: '8110001777' }))
})

describe('envío, ajustes del vestido y otros conceptos', () => {
  it('cada uno suma al total y al plan, se edita y se quita', async () => {
    const base = (await detail()).contract.total_cents
    const photo = await seller.upload('adjustments')
    await seller.post(`/api/contracts/${folio}/lines`, { kind: 'shipping', description: 'Envío exprés', price_cents: 45_000 })
    await seller.post(`/api/contracts/${folio}/lines`, {
      kind: 'alteration', note: 'Subir el dobladillo 3 cm', price_cents: 120_000, file_ids: [photo],
    })
    const d = await seller.post<Detail>(`/api/contracts/${folio}/lines`, { kind: 'other', description: 'Medidas extra', price_cents: 20_000 })
    expect(d.contract.total_cents).toBe(base + 185_000)
    expect(planSum(d)).toBe(d.contract.total_cents)

    const alteration = d.lines.find((l) => l.line_kind === 'alteration') as Line
    expect(alteration).toMatchObject({ note: 'Subir el dobladillo 3 cm', price_cents: 120_000, files: [photo] })
    // Las fotos del ajuste van con su renglón, no sueltas en Documentos.
    expect(d.documents.some((f) => f.id === photo)).toBe(false)

    const edited = await seller.post<Detail>(`/api/contracts/${folio}/lines/${alteration.id}/edit`, {
      note: 'Subir 4 cm', price_cents: 150_000, file_ids: [],
    })
    expect(edited.contract.total_cents).toBe(base + 215_000)
    expect(edited.lines.find((l) => l.id === alteration.id)).toMatchObject({ note: 'Subir 4 cm', files: [] })

    const shipping = d.lines.find((l) => l.line_kind === 'shipping') as Line
    expect(shipping.description).toBe('Envío exprés')
    const removed = await seller.post<Detail>(`/api/contracts/${folio}/lines/${shipping.id}/remove`)
    expect(removed.contract.total_cents).toBe(base + 170_000)
    expect(planSum(removed)).toBe(removed.contract.total_cents)
    expect(removed.timeline.map((e) => e.kind)).toEqual(expect.arrayContaining(['accessory_add', 'line_edit', 'accessory_remove']))
  })

  it('un ajuste sin decir qué se ajusta, un concepto sin nombre o un precio negativo se rechazan', async () => {
    const add = (body: object) => seller.refusal(`/api/contracts/${folio}/lines`, body)
    expect((await add({ kind: 'alteration', price_cents: 100 })).status).toBe(400)
    expect((await add({ kind: 'other', price_cents: 100 })).status).toBe(400)
    expect((await add({ kind: 'shipping', price_cents: -100 })).status).toBe(400)
  })

  it('la foto de otro contrato no se puede tomar para un ajuste', async () => {
    const other = await signedContract(seller, { name: 'Otra', apellido: 'Foto', phone: '8110001778' })
    const theirs = await seller.upload('adjustments', other.contractId)
    const refusal = await seller.refusal(`/api/contracts/${folio}/lines`, { kind: 'alteration', note: 'x', price_cents: 0, file_ids: [theirs] })
    expect(refusal.status).toBeGreaterThanOrEqual(400)
  })
})

describe('el plan de cada clienta', () => {
  it('se cambia en cualquier momento, con sus abonos intactos', async () => {
    const receipt = await seller.upload('receipt', contractId)
    await seller.post('/api/payments', { folio, amount_cents: 200_000, method: 'cash', file_ids: [receipt] })
    const d = await seller.post<Detail>(`/api/contracts/${folio}/plan`, {
      rows: [{ pct: 25, due_type: 'fixed', due_date: '2027-02-10' }, { pct: 75, due_type: 'on_pickup' }],
    })
    expect(d.ledger.coverage.map((r) => r.due_date)).toEqual(['2027-02-10', null])
    expect(planSum(d)).toBe(d.contract.total_cents)
    expect(d.ledger.paid_cents).toBe(200_000)
    expect(d.timeline.some((e) => e.kind === 'plan')).toBe(true)
  })

  it('el plan ya no lleva descuento: no cambia el total ni acepta uno menor', async () => {
    const { contract } = await detail()
    const refusal = await seller.refusal(`/api/contracts/${folio}/plan`, {
      discount_cents: contract.total_cents - 100, rows: [{ amount_cents: 100, due_type: 'on_pickup' }],
    })
    expect(refusal.status).toBe(409)
    expect((await detail()).contract).toMatchObject({ total_cents: contract.total_cents, discount_cents: contract.discount_cents })
  })

  it('ya no hay plantillas de planes en Ajustes', async () => {
    expect(await owner.get<object>('/api/settings')).not.toHaveProperty('plans')
  })
})

describe('estados puestos a mano', () => {
  const all = async () => (await seller.get<{ statuses: Status[] }>('/api/clients/statuses')).statuses

  it('vienen los cuatro de la tienda y la vendedora los asigna; no cambian nada más', async () => {
    const statuses = await all()
    expect(statuses).toHaveLength(4)
    const before = await detail()
    const cancelled = statuses.find((s) => /cancelado/i.test(s.name)) as Status
    await seller.post(`/api/clients/${before.customer.id}/status`, { status_id: cancelled.id })

    const after = await detail()
    expect(after.customer.status_id).toBe(cancelled.id)
    expect({ ...after, customer: null, timeline: null }).toEqual({ ...before, customer: null, timeline: null })
    const listed = await seller.get<{ results: { customer_id: number; status_id: number | null }[] }>('/api/clients?all=1')
    expect(listed.results.filter((r) => r.status_id === cancelled.id).map((r) => r.customer_id)).toEqual([before.customer.id])
    await seller.post(`/api/clients/${before.customer.id}/status`, { status_id: null })
    expect((await detail()).customer.status_id).toBeNull()
  })

  it('sólo la dueña los administra, hasta diez y sin repetir', async () => {
    expect((await seller.refusal('/api/clients/statuses', { name: 'Nuevo' })).status).toBe(403)
    const first = (await all())[0] as Status
    expect((await owner.refusal('/api/clients/statuses', { name: first.name.toUpperCase() })).status).toBe(409)
    for (let n = (await all()).length; n < 10; n++) await owner.post('/api/clients/statuses', { name: `Extra ${n}` })
    expect((await owner.refusal('/api/clients/statuses', { name: 'Once' })).status).toBe(409)

    // Quitar uno en uso deja a la clienta sin estado, no la borra.
    const extra = (await all()).find((s) => s.name === 'Extra 4') as Status
    const { customer } = await detail()
    await seller.post(`/api/clients/${customer.id}/status`, { status_id: extra.id })
    await owner.patch(`/api/clients/statuses/${extra.id}`, { name: 'Renombrado' })
    await owner.del(`/api/clients/statuses/${extra.id}`)
    expect((await detail()).customer.status_id).toBeNull()
    for (const s of (await all()).filter((x) => x.name.startsWith('Extra'))) await owner.del(`/api/clients/statuses/${s.id}`)
  })

  it('el estado de otra sucursal no se puede asignar', async () => {
    const cdmx = new Kiosk()
    await cdmx.login('cdmx', 'owner', '4242')
    const [theirs] = (await cdmx.get<{ statuses: Status[] }>('/api/clients/statuses')).statuses
    const { customer } = await detail()
    expect((await seller.refusal(`/api/clients/${customer.id}/status`, { status_id: theirs?.id })).status).toBe(404)
  })
})

describe('datos y documentos', () => {
  it('se corrigen los datos y queda en el historial', async () => {
    const { customer } = await detail()
    await seller.post(`/api/clients/${customer.id}/edit`, { name: 'Ficha', apellido: 'Corregida', phone: '8110001799', wedding_date: '2027-11-20' })
    const after = await detail()
    expect(after.customer).toMatchObject({ phone: '8110001799', wedding_date: '2027-11-20' })
    expect(after.timeline.some((e) => e.kind === 'data')).toBe(true)
    expect((await seller.refusal(`/api/clients/${customer.id}/edit`, { name: '', phone: '8110001799' })).status).toBe(400)
  })

  it('un documento con nombre se puede quitar; el contrato firmado no', async () => {
    const id = await seller.upload('adjustments', contractId, 'Guía de envío')
    expect((await detail()).documents.find((f) => f.id === id)?.label).toBe('Guía de envío')
    await seller.post(`/api/contracts/${folio}/documents/${id}/remove`)
    expect((await detail()).documents.some((f) => f.id === id)).toBe(false)

    const signed = (await detail()).documents.find((f) => f.label === null) as { id: string }
    expect((await seller.refusal(`/api/contracts/${folio}/documents/${signed.id}/remove`)).status).toBe(404)
  })
})

describe('avance del vestido', () => {
  it('se registra paso por paso y no se entrega con saldo', async () => {
    const step = (action: string) => seller.post<Detail>(`/api/contracts/${folio}/progress`, { action })
    await step('tailoring/start')
    const d = await step('tailoring/done')
    expect(d.progress.filter((p) => p.at !== null)).toHaveLength(2)
    expect((await seller.refusal(`/api/contracts/${folio}/progress`, { action: 'deliver' })).status).toBe(409)
  })
})

describe('medidas para después', () => {
  it('la venta sigue sin la hoja de medidas y se firma', async () => {
    const id = (await seller.post<{ id: number }>('/api/sessions', { device_label: 'sin medidas' })).id
    const { items } = await seller.get<{ items: { id: number; kind: string; acquisition: string }[] }>(`/api/items/kiosk?session=${id}`)
    const dress = items.find((i) => i.kind === 'dress' && i.acquisition === 'pedido') as { id: number }
    const chosen = await seller.post<{ contract_id: number }>(`/api/sessions/${id}/select`, { item_id: dress.id })
    await seller.post(`/api/sessions/${id}/bride`, { name: 'Sin', apellido: 'Medidas', phone: '8110001780', wedding_date: '2027-12-04' })
    await seller.post(`/api/sessions/${id}/sheet-signed`, { deferred: true })
    await seller.post(`/api/sessions/${id}/terms`, { rows: [{ pct: 100, due_type: 'on_pickup' }] })
    await seller.post(`/api/sessions/${id}/contract-printed`)
    await seller.upload('contract', chosen.contract_id)
    expect((await seller.post<{ status: string }>(`/api/sessions/${id}/sign`)).status).toBe('active')
    await sql(`UPDATE items SET quantity = quantity + 1 WHERE id = ${dress.id}`)
  })
})
