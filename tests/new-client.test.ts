import { beforeAll, describe, expect, it } from 'vitest'
import { Kiosk, sql } from './helpers/client'
import { PLAN_40_30_30 } from './helpers/contract'

/**
 * Una clienta nueva desde Clientes, sin sesión de venta: su contrato nace activo,
 * se llena con lo que sea y cuenta como venta desde lo primero que se le cobra.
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

  it('nace activa, descuenta al agregar y cuenta en el reporte', async () => {
    const sales = async (folio: string) => (await owner.get<{ ventas: { folio: string; dress: { code: string } | null; accessories: { code: string }[]; total_cents: number; added_after: unknown[] }[] }>('/api/reports/period')).ventas.filter((v) => v.folio === folio)
    const row = async (id: number) => (await seller.get<{ results: { customer_id: number; contract_status: string; unsigned: number; measured: number }[] }>('/api/clients?q=8110004455')).results.filter((r) => r.customer_id === id)
    const { folio, customer_id } = await create()
    expect(await row(customer_id)).toEqual([expect.objectContaining({ contract_status: 'active', unsigned: 1, measured: 0 })])
    expect(await sales(folio)).toEqual([]) // vacía todavía no es venta

    await seller.post(path(folio, '/lines'), { kind: 'item', item_id: ids['NC-CERO'] })
    expect(await quantity(ids['NC-CERO'] as number)).toBe(-1)
    await seller.post(path(folio, '/lines'), { kind: 'item', item_id: ids['NC-NADA'], price_cents: 200_000 })
    expect(await quantity(ids['NC-NADA'] as number)).toBe(-1)
    const d = await seller.post<Detail>(path(folio, '/lines'), { kind: 'shipping', price_cents: 50_000 })
    expect(d.contract).toMatchObject({ status: 'active', total_cents: 1_250_000 })
    expect(d.lines.map((l) => l.line_kind)).toEqual(['dress', 'accessory', 'shipping'])
    expect(await sales(folio)).toEqual([expect.objectContaining({
      total_cents: 1_250_000, dress: expect.objectContaining({ code: 'NC-CERO' }), accessories: [expect.objectContaining({ code: 'NC-NADA' })], added_after: [],
    })])

    // Se cobra sin plan ni foto del contrato; la foto sólo cambia su avance.
    await seller.post('/api/payments', { folio, amount_cents: 100_000, method: 'cash', file_ids: [await seller.upload('receipt', d.contract.id)] })
    await seller.upload('contract', d.contract.id)
    // Una sola clienta en la lista, no un renglón por sesión.
    expect(await row(customer_id)).toEqual([expect.objectContaining({ contract_status: 'active', unsigned: 0 })])
  })

  it('un anticipo antes de escoger nada no la da por liquidada', async () => {
    const { folio } = await create({ phone: '8110004488' })
    const { contract } = await seller.get<Detail>(path(folio))
    await seller.post('/api/payments', { folio, amount_cents: 50_000, method: 'cash', file_ids: [await seller.upload('receipt', contract.id)] })
    expect((await seller.get<Detail>(path(folio))).contract.status).toBe('active')
    const d = await seller.post<Detail & { ledger: { balance_cents: number } }>(path(folio, '/lines'), { kind: 'other', description: 'Velo', price_cents: 80_000 })
    expect(d).toMatchObject({ contract: { status: 'active' }, ledger: { balance_cents: 30_000 } })
  })

  it('una ficha que se quedó en borrador se activa al abrirla y descuenta una sola vez', async () => {
    const { folio } = await create({ phone: '8110004499' })
    const { contract } = await seller.get<Detail>(path(folio))
    const id = ids['NC-RETIRADO'] as number
    await sql(`INSERT INTO contract_items (contract_id, item_id, description, price_cents, line_kind, sort) VALUES (${contract.id}, ${id}, 'Vestido retirado', 500000, 'dress', 1);
      UPDATE contracts SET status = 'draft', total_cents = 500000 WHERE id = ${contract.id}`)
    const before = await quantity(id) as number
    await Promise.all([seller.get(path(folio)), owner.get(path(folio))])
    expect((await seller.get<Detail>(path(folio))).contract.status).toBe('active')
    expect(await quantity(id)).toBe(before - 1)
    const { ventas } = await owner.get<{ ventas: { folio: string }[] }>('/api/reports/period')
    expect(ventas.filter((v) => v.folio === folio)).toHaveLength(1)
  })

  it('todo el recorrido: agregar, ajustar, puntos, documentos, abonos, más medidas y cambios', async () => {
    const { folio, customer_id } = await create({ phone: '+52 81 1000 4477' })
    await seller.post(path(folio, '/lines'), { kind: 'item', item_id: ids['NC-CERO'] })
    await seller.post(path(folio, '/plan'), { rows: PLAN_40_30_30 })

    // Ajustar el precio: el plan sigue sumando el total.
    const adjusted = await seller.post<Detail & { installments: { amount_cents: number }[]; adjustments: unknown[] }>(
      path(folio, '/adjust'), { delta_cents: -100_000, reason: 'Precio acordado' })
    expect(adjusted.contract).toMatchObject({ status: 'active', total_cents: 900_000 })
    expect(adjusted.installments.reduce((n, i) => n + i.amount_cents, 0)).toBe(900_000)
    expect(adjusted.adjustments).toHaveLength(1)
    // Y sale como un renglón más en el contrato impreso.
    const { contract_body } = await seller.get<{ contract_body: string }>(path(folio, '/print'))
    expect(contract_body).toContain('Ajuste: Precio acordado — -$1,000')
    // Quitar el vestido dejaría el total en negativo: se dice qué hacer.
    expect((await seller.refusal(path(folio, `/lines/${adjusted.lines[0]?.id}/remove`))).error).toMatch(/Ajustar/)

    await seller.post(`/api/points/${customer_id}`, { points: 50, reason: 'Bienvenida' })
    await seller.upload('measurement_sheet', adjusted.contract.id)
    await seller.upload('contract', adjusted.contract.id)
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

  it('el vestido se quita y el otro toma su lugar; sin nada ya no es venta', async () => {
    const { folio } = await create({ phone: '8110004466' })
    await seller.post(path(folio, '/lines'), { kind: 'item', item_id: ids['NC-CERO'] })
    const two = await seller.post<Detail>(path(folio, '/lines'), { kind: 'item', item_id: ids['NC-VISTO'] })
    const left = await seller.post<Detail>(path(folio, `/lines/${two.lines[0]?.id}/remove`))
    expect(left.lines.map((l) => l.line_kind)).toEqual(['dress'])
    expect(left.item?.id).toBe(ids['NC-VISTO'])
    const none = await seller.post<Detail>(path(folio, `/lines/${left.lines[0]?.id}/remove`))
    expect(none).toMatchObject({ lines: [], contract: { status: 'active', total_cents: 0 } })
    const { ventas, sin_venta } = await owner.get<{ ventas: { folio: string }[]; sin_venta: { phone: string }[] }>('/api/reports/period')
    expect(ventas.filter((v) => v.folio === folio)).toEqual([])
    expect(sin_venta.filter((v) => v.phone.endsWith('8110004466'))).toEqual([])
  })
})
