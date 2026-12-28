import { beforeAll, describe, expect, it } from 'vitest'
import { Kiosk, sql } from './helpers/client'
import { PLAN_40_30_30 } from './helpers/contract'

/**
 * Una clienta nueva desde Clientes, sin sesión de venta: su ficha en borrador se
 * llena con lo que sea, y al activarla es una venta como cualquier otra.
 */
interface Line { id: number; description: string; line_kind: string; price_cents: number }
interface Detail { contract: { id: number; status: string; total_cents: number }; lines: Line[]; item: { id: number } | null }

const seller = new Kiosk()
const owner = new Kiosk()
const ids: Record<string, number> = {}
const path = (folio: string, rest = '') => `/api/contracts/${folio}${rest}`
const quantity = async (id: number) => (await owner.get<{ item: { quantity: number | null } }>(`/api/items/${id}`)).item.quantity
const create = (over: object = {}) => seller.post<{ customer_id: number; folio: string }>('/api/clients', {
  name: 'Ficha', apellido: 'Nueva', phone: '8110004455', wedding_date: null, ...over,
})

beforeAll(async () => {
  await seller.login('mty', 'seller', '1111')
  await owner.login('mty', 'owner', '4242')
  // Tres vestidos que antes no salían o no se dejaban: en cero, sin cantidad ni
  // precio, y abierto en otra tableta.
  await sql(`INSERT INTO items (store_id, code, name, kind, acquisition, condition, price_cents, quantity, status) VALUES
    ('mty', 'NC-CERO', 'Vestido en cero', 'dress', 'unidad', 'nuevo', 1000000, 0, 'available'),
    ('mty', 'NC-NADA', 'Vestido sin datos', 'dress', 'unidad', 'nuevo', 0, NULL, 'available'),
    ('mty', 'NC-VISTO', 'Vestido abierto', 'dress', 'unidad', 'nuevo', 500000, 1, 'watching'),
    ('mty', 'NC-RETIRADO', 'Vestido retirado', 'dress', 'unidad', 'nuevo', 500000, 1, 'retired')`)
  const { items } = await seller.get<{ items: { id: number; code: string }[] }>('/api/items?q=NC-')
  for (const i of items) ids[i.code] = i.id
})

describe('todo el inventario se puede escoger', () => {
  it('sale en la lista de «Agregar» y en la sesión de venta, sin importar sus datos', async () => {
    const codes = ['NC-CERO', 'NC-NADA', 'NC-VISTO', 'NC-RETIRADO']
    const list = await seller.get<{ items: { code: string }[] }>('/api/items')
    expect(list.items.map((i) => i.code)).toEqual(expect.arrayContaining(codes))
    const kiosk = await seller.get<{ items: { code: string }[] }>('/api/items/kiosk')
    expect(kiosk.items.map((i) => i.code)).toEqual(expect.arrayContaining(codes))
  })
})

describe('clienta nueva', () => {
  it('pide nombre, apellido y teléfono de 10 dígitos, y una boda que exista y no haya pasado', async () => {
    const bad = (body: object) => seller.refusal('/api/clients', { name: 'X', phone: '8110004455', ...body })
    expect((await bad({ name: ' ' })).status).toBe(400)
    expect((await bad({})).error).toMatch(/apellido/)
    expect((await bad({ apellido: 'Y', phone: '123' })).error).toMatch(/10 dígitos/)
    expect((await bad({ apellido: 'Y', phone: '85235692865982659836459836459834' })).error).toMatch(/10 dígitos/)
    expect((await bad({ apellido: 'Y', wedding_date: '2027-02-31' })).error).toMatch(/no es válida/)
    expect((await bad({ apellido: 'Y', wedding_date: '2020-01-01' })).error).toMatch(/anterior a hoy/)
  })

  it('se llena, se activa, descuenta del inventario y cuenta en el reporte', async () => {
    const { folio, customer_id } = await create()
    const { results } = await seller.get<{ results: { customer_id: number; contract_status: string; contract_session_id: number | null }[] }>('/api/clients?q=8110004455')
    expect(results.find((r) => r.customer_id === customer_id)).toMatchObject({ contract_status: 'draft', contract_session_id: null })

    await seller.post(path(folio, '/lines'), { kind: 'item', item_id: ids['NC-CERO'] })
    await seller.post(path(folio, '/lines'), { kind: 'item', item_id: ids['NC-NADA'], price_cents: 200_000 })
    const d = await seller.post<Detail>(path(folio, '/lines'), { kind: 'shipping', price_cents: 50_000 })
    expect(d.contract).toMatchObject({ status: 'draft', total_cents: 1_250_000 })
    expect(d.lines.map((l) => l.line_kind)).toEqual(['dress', 'accessory', 'shipping'])
    expect(await quantity(ids['NC-CERO'] as number)).toBe(0) // todavía no se vende

    // Sin plan ni foto no se activa, ni se cobra.
    expect((await seller.refusal(path(folio, '/sign'))).status).toBe(409)
    await seller.post(path(folio, '/plan'), { rows: PLAN_40_30_30 })
    expect((await seller.refusal(path(folio, '/sign'))).error).toMatch(/foto/)
    expect((await seller.refusal('/api/payments', { folio, amount_cents: 100, method: 'cash', file_ids: ['x'] })).status).toBe(409)

    await seller.upload('contract', d.contract.id)
    const signed = await seller.post<Detail>(path(folio, '/sign'))
    expect(signed.contract.status).toBe('active')
    expect(await quantity(ids['NC-CERO'] as number)).toBe(-1)
    expect(await quantity(ids['NC-NADA'] as number)).toBe(-1)

    // Activarlo otra vez no vuelve a descontar.
    expect((await seller.refusal(path(folio, '/sign'))).status).toBe(409)
    expect(await quantity(ids['NC-CERO'] as number)).toBe(-1)

    const { ventas } = await owner.get<{ ventas: { folio: string; dress: { code: string } | null; total_cents: number }[] }>('/api/reports/period')
    expect(ventas.filter((v) => v.folio === folio)).toEqual([expect.objectContaining({ total_cents: 1_250_000, dress: expect.objectContaining({ code: 'NC-CERO' }) })])
    // Una sola clienta en la lista, no un renglón por sesión.
    const after = await seller.get<{ results: { customer_id: number }[] }>('/api/clients?q=8110004455')
    expect(after.results.filter((r) => r.customer_id === customer_id)).toHaveLength(1)
  })

  it('todo el recorrido: agregar, ajustar, puntos, documentos, abonos, más medidas y cambios', async () => {
    const { folio, customer_id } = await create({ phone: '+52 81 1000 4477' })
    await seller.post(path(folio, '/lines'), { kind: 'item', item_id: ids['NC-CERO'] })
    await seller.post(path(folio, '/plan'), { rows: PLAN_40_30_30 })

    // Ajustar el precio, todavía en borrador: el plan sigue sumando el total.
    const adjusted = await seller.post<Detail & { installments: { amount_cents: number }[]; adjustments: unknown[] }>(
      path(folio, '/adjust'), { delta_cents: -100_000, reason: 'Precio acordado' })
    expect(adjusted.contract).toMatchObject({ status: 'draft', total_cents: 900_000 })
    expect(adjusted.installments.reduce((n, i) => n + i.amount_cents, 0)).toBe(900_000)
    expect(adjusted.adjustments).toHaveLength(1)
    // Quitar el vestido dejaría el total en negativo: se dice qué hacer.
    expect((await seller.refusal(path(folio, `/lines/${adjusted.lines[0]?.id}/remove`))).error).toMatch(/Ajustar/)

    await seller.post(`/api/points/${customer_id}`, { points: 50, reason: 'Bienvenida' })
    await seller.upload('measurement_sheet', adjusted.contract.id)
    await seller.upload('contract', adjusted.contract.id)
    await seller.post(path(folio, '/sign'))

    const pay = async (amount_cents: number) => seller.post('/api/payments', {
      folio, amount_cents, method: 'cash', file_ids: [await seller.upload('receipt', adjusted.contract.id)],
    })
    await pay(360_000)
    await pay(100_000)
    await seller.upload('adjustments', adjusted.contract.id)

    const more = await seller.post<Detail>(path(folio, '/lines'), { kind: 'shipping', price_cents: 30_000 })
    expect(more.contract.total_cents).toBe(930_000)
    const shipping = more.lines.find((l) => l.line_kind === 'shipping')
    const end = await seller.post<Detail & { ledger: { paid_cents: number; balance_cents: number }; documents: { kind: string }[]; points_balance: number }>(
      path(folio, `/lines/${shipping?.id}/remove`))
    expect(end.ledger).toMatchObject({ paid_cents: 460_000, balance_cents: 440_000 })
    expect(end.points_balance).toBe(50)
    expect(end.documents.map((d) => d.kind).sort()).toEqual(['adjustments', 'contract', 'measurement_sheet', 'receipt', 'receipt'])
  })

  it('en borrador el vestido se quita y el otro toma su lugar', async () => {
    const { folio } = await create({ phone: '8110004466' })
    await seller.post(path(folio, '/lines'), { kind: 'item', item_id: ids['NC-CERO'] })
    const two = await seller.post<Detail>(path(folio, '/lines'), { kind: 'item', item_id: ids['NC-VISTO'] })
    const left = await seller.post<Detail>(path(folio, `/lines/${two.lines[0]?.id}/remove`))
    expect(left.lines.map((l) => l.line_kind)).toEqual(['dress'])
    expect(left.item?.id).toBe(ids['NC-VISTO'])
    const none = await seller.post<Detail>(path(folio, `/lines/${left.lines[0]?.id}/remove`))
    expect(none).toMatchObject({ lines: [], contract: { total_cents: 0 } })
  })
})
