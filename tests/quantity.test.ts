import { beforeAll, describe, expect, it } from 'vitest'
import { Kiosk, sql } from './helpers/client'
import { PLAN_40_30_30 } from './helpers/contract'

/**
 * La cantidad se lleva a mano. Lo único que la mueve sola es una venta, que
 * descuenta uno: al firmar, o al agregar algo a un contrato ya firmado. Nada la
 * devuelve, y nunca detiene una venta: puede quedar en negativo hasta que
 * alguien la corrija.
 */

interface ItemRow {
  id: number; code: string; name: string; kind: string; acquisition: string
  quantity: number | null; available: boolean; price_cents: number
}

const owner = new Kiosk()
const seller = new Kiosk()

/** Un vestido por pedido: nunca se aparta, así que lo pueden usar varias sesiones a la vez sin chocar. */
async function makeDress(code: string, opts: { quantity?: number | null } = {}): Promise<ItemRow> {
  const { id } = await owner.post<{ id: number }>('/api/items', {
    code, name: `Vestido ${code}`, brand: 'Lanesta', kind: 'dress', acquisition: 'pedido',
    condition: 'nuevo', price_cents: 1_000_000,
    quantity: opts.quantity ?? 50,
  })
  const photo = await owner.upload('item_photo')
  await owner.put(`/api/items/${id}/photos`, { photos: [{ file_id: photo, is_primary: true }] })
  if (opts.quantity === null) await blank(id)
  return (await owner.get<{ item: ItemRow }>(`/api/items/${id}`)).item
}

/** Sin contar, como quedó lo importado del sitio antes de que fuera obligatoria. */
const blank = (id: number) => sql(`UPDATE items SET quantity = NULL WHERE id = ${id}`)
const stock = async (id: number) => (await owner.get<{ item: ItemRow }>(`/api/items/${id}`)).item.quantity

async function makeAccessory(code: string, opts: { acquisition?: string; quantity?: number; kind?: string } = {}): Promise<ItemRow> {
  const { id } = await owner.post<{ id: number }>('/api/items', {
    code, name: `Accesorio ${code}`, kind: opts.kind ?? 'mantilla',
    acquisition: opts.acquisition ?? 'unidad', condition: 'nuevo',
    price_cents: 50_000, cost_cents: 10_000, size: 'Única',
    quantity: opts.quantity ?? 1,
  })
  const photo = await owner.upload('item_photo')
  await owner.put(`/api/items/${id}/photos`, { photos: [{ file_id: photo, is_primary: true }] })
  return (await owner.get<{ item: ItemRow }>(`/api/items/${id}`)).item
}

/** El recorrido completo hasta firmar, con un vestido por pedido y los accesorios dados. */
async function sellThrough(dress: ItemRow, accessoryIds: number[]): Promise<string> {
  const session = (await seller.post<{ id: number }>('/api/sessions', { device_label: 'cantidad' })).id
  const { folio, contract_id: contractId } = await seller.post<{ folio: string; contract_id: number }>(
    `/api/sessions/${session}/select`, { item_id: dress.id, pin: '1111', accessory_item_ids: accessoryIds },
  )
  await seller.post(`/api/sessions/${session}/bride`, {
    name: 'Cantidad', apellido: 'Prueba', phone: '8110000000', wedding_date: '2027-12-04',
  })
  await seller.post(`/api/sessions/${session}/sheet-printed`)
  await seller.upload('measurement_sheet', contractId)
  await seller.post(`/api/sessions/${session}/sheet-signed`)
  await seller.post(`/api/sessions/${session}/terms`, { rows: PLAN_40_30_30 })
  await seller.post(`/api/sessions/${session}/contract-printed`)
  await seller.upload('contract', contractId)
  await seller.post(`/api/sessions/${session}/sign`)
  return folio
}

beforeAll(async () => {
  await owner.login('mty', 'owner', '4242')
  await seller.login('mty', 'seller', '1111')
})

describe('se descuenta sólo cuando la venta pasa de verdad', () => {
  it('elegirlo en un contrato todavía borrador no toca la existencia', async () => {
    const dress = await makeDress('qty-d1')
    const accessory = await makeAccessory('qty-a1', { quantity: 1 })
    const session = (await seller.post<{ id: number }>('/api/sessions', { device_label: 'borrador' })).id
    await seller.post(`/api/sessions/${session}/select`, { item_id: dress.id, pin: '1111', accessory_item_ids: [accessory.id] })

    const after = await owner.get<{ item: ItemRow }>(`/api/items/${accessory.id}`)
    expect(after.item.quantity).toBe(1)
    expect(after.item.available).toBe(true)
  })

  it('firmar sí la descuenta, y en cero deja de estar disponible', async () => {
    const dress = await makeDress('qty-d2')
    const accessory = await makeAccessory('qty-a2', { quantity: 1 })
    await sellThrough(dress, [accessory.id])

    const after = await owner.get<{ item: ItemRow }>(`/api/items/${accessory.id}`)
    expect(after.item.quantity).toBe(0)
    expect(after.item.available).toBe(false)

    // También se ve así en las dos listas que la tienda consulta.
    const list = await owner.get<{ items: ItemRow[] }>('/api/items?q=qty-a2')
    expect(list.items.find((i) => i.id === accessory.id)?.available).toBe(false)
  })

  it('en cero también se vende, y queda en negativo', async () => {
    const dress = await makeDress('qty-d3', { quantity: 0 })
    const accessory = await makeAccessory('qty-a3', { quantity: 0 })
    await sellThrough(dress, [accessory.id])
    expect(await stock(dress.id)).toBe(-1)
    expect(await stock(accessory.id)).toBe(-1)
    await sellThrough(dress, [])
    expect(await stock(dress.id)).toBe(-2)
  })

  it('sin contar también se vende: el blanco cuenta como cero y queda en -1', async () => {
    const dress = await makeDress('qty-d6', { quantity: null })
    await sellThrough(dress, [])
    expect(await stock(dress.id)).toBe(-1)
  })
})

describe('un artículo agregado después de firmado también la descuenta', () => {
  it('haya o no existencias; quitarlo no la devuelve', async () => {
    const folio = await sellThrough(await makeDress('qty-d4'), [])
    const accessory = await makeAccessory('qty-a4', { quantity: 0 })

    const { lines } = await seller.post<{ lines: { id: number; item_id: number | null }[] }>(
      `/api/contracts/${folio}/lines`, { kind: 'item', item_id: accessory.id })
    expect(await stock(accessory.id)).toBe(-1)

    const line = lines.find((l) => l.item_id === accessory.id) as { id: number }
    await seller.post(`/api/contracts/${folio}/lines/${line.id}/remove`)
    expect(await stock(accessory.id)).toBe(-1)
  })

  it('cancelar el contrato tampoco la devuelve', async () => {
    const dress = await makeDress('qty-d5', { quantity: 3 })
    const folio = await sellThrough(dress, [])
    expect(await stock(dress.id)).toBe(2)
    await sql(`UPDATE contracts SET status = 'cancelled' WHERE folio = '${folio}'`)
    expect(await stock(dress.id)).toBe(2)
  })
})

describe('la cantidad es obligatoria y nunca se guarda en negativo', () => {
  const base = { name: 'Sin cantidad', kind: 'tiara', acquisition: 'unidad', condition: 'nuevo', price_cents: 50_000 }

  it('al dar de alta', async () => {
    for (const who of [owner, seller]) {
      expect((await who.refusal('/api/items', { ...base, code: 'qty-n1' })).status).toBe(400)
      expect((await who.refusal('/api/items', { ...base, code: 'qty-n1', quantity: '' })).status).toBe(400)
      expect((await who.refusal('/api/items', { ...base, code: 'qty-n1', quantity: -1 })).status).toBe(400)
      expect((await who.refusal('/api/items', { ...base, code: 'qty-n1', quantity: 1.5 })).status).toBe(400)
    }
    expect((await owner.post<{ id: number }>('/api/items', { ...base, code: 'qty-n1', quantity: 0 })).id).toBeGreaterThan(0)
  })

  it('al editar: ni en blanco ni en negativo, y lo que estaba mal hay que corregirlo para guardar', async () => {
    const accessory = await makeAccessory('qty-n2', { quantity: 3 })
    for (const quantity of [null, '', -1]) {
      const refusal = await owner.refusal(`/api/items/${accessory.id}`, { quantity }, 'PATCH')
      expect(refusal.status).toBe(400)
      expect(refusal.error).toMatch(/cantidad/i)
    }
    expect(await stock(accessory.id)).toBe(3)

    await sql(`UPDATE items SET quantity = -2 WHERE id = ${accessory.id}`)
    expect((await owner.refusal(`/api/items/${accessory.id}`, { name: 'Otro' }, 'PATCH')).status).toBe(400)
    expect((await seller.refusal(`/api/items/${accessory.id}`, { quantity: -2 }, 'PATCH')).status).toBe(400)
    await owner.patch(`/api/items/${accessory.id}`, { name: 'Otro', quantity: 1 })
    expect(await stock(accessory.id)).toBe(1)
  })
})

describe('filtro rápido «No disponible» y cambio de tipo', () => {
  it('la lista filtra y cuenta lo que está en cero', async () => {
    const zero = await makeAccessory('qty-f1', { quantity: 0 })
    const counted = await makeAccessory('qty-f2', { quantity: 4 })

    const all = await owner.get<{ items: ItemRow[]; unavailable_count: number }>('/api/items?q=qty-f')
    expect(all.items.map((i) => i.id)).toEqual(expect.arrayContaining([zero.id, counted.id]))
    expect(all.unavailable_count).toBe(1)

    // «Disponible» no incluye lo que está en cero; «Todos» sí lo cuenta.
    const avail = await owner.get<{ items: ItemRow[]; counts: { status: string; n: number }[]; total: number }>(
      '/api/items?q=qty-f&status=available',
    )
    expect(avail.items.map((i) => i.id)).toEqual([counted.id])
    expect(avail.counts.find((c) => c.status === 'available')?.n).toBe(1)
    expect(avail.total).toBe(2)

    const only = await owner.get<{ items: ItemRow[] }>('/api/items?q=qty-f&unavailable=1')
    expect(only.items.map((i) => i.id)).toEqual([zero.id])
  })

  it('el tipo se puede cambiar desde la ficha', async () => {
    const accessory = await makeAccessory('qty-f3', { quantity: 2 })
    await owner.patch(`/api/items/${accessory.id}`, { kind: 'tiara' })
    const after = (await owner.get<{ item: ItemRow }>(`/api/items/${accessory.id}`)).item
    expect(after.kind).toBe('tiara')
    expect(after.quantity).toBe(2)
  })
})

describe('ordenar por cantidad y el cero que manda sobre lo demás', () => {
  it('ordena de verdad por cantidad, con lo que no se cuenta al final en los dos sentidos', async () => {
    const five = await makeAccessory('qty-s1', { quantity: 5 })
    const zero = await makeAccessory('qty-s2', { quantity: 0 })
    const two = await makeAccessory('qty-s3', { quantity: 2 })
    const uncounted = await makeAccessory('qty-s4', { acquisition: 'pedido' })
    await blank(uncounted.id)
    const negative = await makeAccessory('qty-s6', { quantity: 0 })
    await sql(`UPDATE items SET quantity = -3 WHERE id = ${negative.id}`)
    // Un artículo incompleto ya no sube al principio por encima del orden elegido.
    const { id: incomplete } = await owner.post<{ id: number }>('/api/items', {
      code: 'qty-s5', name: 'Sin precio', kind: 'tiara', acquisition: 'unidad', condition: 'nuevo',
      price_cents: 0, quantity: 1,
    })

    const ids = (r: { items: ItemRow[] }) => r.items.map((i) => i.id)
    const asc = await owner.get<{ items: ItemRow[] }>('/api/items?q=qty-s&sort=quantity&dir=asc')
    expect(ids(asc)).toEqual([negative.id, zero.id, incomplete, two.id, five.id, uncounted.id])
    const desc = await owner.get<{ items: ItemRow[] }>('/api/items?q=qty-s&sort=quantity&dir=desc')
    expect(ids(desc)).toEqual([five.id, two.id, incomplete, zero.id, negative.id, uncounted.id])
  })

  it('en cero no se marca «falta» aunque no tenga precio, y aun así se puede elegir', async () => {
    const { id } = await owner.post<{ id: number }>('/api/items', {
      code: 'qty-z1', name: 'Agotado sin precio', kind: 'cinto', acquisition: 'unidad', condition: 'nuevo',
      price_cents: 0, quantity: 0,
    })
    const item = (await owner.get<{ item: ItemRow & { needs_review: number; review_fields: string | null } }>(`/api/items/${id}`)).item
    expect(item.needs_review).toBe(0)
    expect(item.review_fields).toBeNull()
    expect(item.available).toBe(false)

    const session = (await seller.post<{ id: number }>('/api/sessions', { device_label: 'cero' })).id
    await seller.post(`/api/sessions/${session}/favorites`, { item_id: id })
    await seller.post(`/api/sessions/${session}/close`, { pin: '1111' })

    // Al volver a haber existencia, lo que faltaba vuelve a contar.
    await owner.patch(`/api/items/${id}`, { quantity: 3 })
    const back = (await owner.get<{ item: { needs_review: number; review_fields: string | null } }>(`/api/items/${id}`)).item
    expect(back.needs_review).toBe(1)
    expect(back.review_fields).toMatch(/price/)
  })
})
