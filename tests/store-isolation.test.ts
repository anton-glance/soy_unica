import { beforeAll, describe, expect, it } from 'vitest'
import { Kiosk } from './helpers/client'

/**
 * Monterrey y CDMX son dos inventarios separados dentro de la misma base. Lo que
 * se da de alta en una sucursal no puede verse, tocarse ni contarse desde la
 * otra, por ninguna de las rutas que leen inventario.
 */

const mty = new Kiosk()
const cdmx = new Kiosk()

beforeAll(async () => {
  await mty.login('mty', 'owner', '4242')
  await cdmx.login('cdmx', 'owner', '4242')
})

async function make(k: Kiosk, code: string): Promise<number> {
  const { id } = await k.post<{ id: number }>('/api/items', {
    code, name: `Aislado ${code}`, brand: 'Lanesta', kind: 'dress', acquisition: 'unidad',
    condition: 'nuevo', price_cents: 1_000_000, quantity: 3,
  })
  const photo = await k.upload('item_photo')
  await k.put(`/api/items/${id}/photos`, { photos: [{ file_id: photo, is_primary: true }] })
  return id
}

interface ListRow { id: number; store_id: string; code: string }
const list = (k: Kiosk, q: string) => k.get<{ items: ListRow[]; total: number }>(`/api/items?q=${q}`)

describe('lo que se da de alta en una sucursal no aparece en la otra', () => {
  it('un artículo de CDMX no se ve en Monterrey, y al revés', async () => {
    const inCdmx = await make(cdmx, 'iso-c1')
    const inMty = await make(mty, 'iso-m1')

    const cdmxSees = await list(cdmx, 'iso-')
    expect(cdmxSees.items.map((i) => i.id)).toEqual([inCdmx])
    expect(cdmxSees.items.every((i) => i.store_id === 'cdmx')).toBe(true)

    const mtySees = await list(mty, 'iso-')
    expect(mtySees.items.map((i) => i.id)).toEqual([inMty])
    expect(mtySees.items.every((i) => i.store_id === 'mty')).toBe(true)
  })

  it('no se puede abrir, editar ni borrar el artículo de la otra sucursal', async () => {
    const inCdmx = await make(cdmx, 'iso-c2')

    const read = await mty.refusal(`/api/items/${inCdmx}`, undefined, 'GET')
    expect(read.status).toBe(404)
    const edit = await mty.refusal(`/api/items/${inCdmx}`, { price_cents: 1 }, 'PATCH')
    expect(edit.status).toBe(404)
    const del = await mty.refusal(`/api/items/${inCdmx}`, undefined, 'DELETE')
    expect(del.status).toBe(404)

    // Y sigue intacto en su sucursal.
    const still = await cdmx.get<{ item: { price_cents: number; store_id: string } }>(`/api/items/${inCdmx}`)
    expect(still.item.price_cents).toBe(1_000_000)
    expect(still.item.store_id).toBe('cdmx')
  })

  it('el catálogo del kiosco, el CSV y los conteos de cada sucursal sólo traen lo suyo', async () => {
    await make(cdmx, 'iso-c3')
    await make(mty, 'iso-m3')

    const kioskC = await cdmx.get<{ items: { code: string }[] }>('/api/items/kiosk')
    expect(kioskC.items.some((i) => i.code === 'iso-c3')).toBe(true)
    expect(kioskC.items.some((i) => i.code === 'iso-m3')).toBe(false)
    const kioskM = await mty.get<{ items: { code: string }[] }>('/api/items/kiosk')
    expect(kioskM.items.some((i) => i.code === 'iso-m3')).toBe(true)
    expect(kioskM.items.some((i) => i.code === 'iso-c3')).toBe(false)

    const csvM = await (await mty.raw('/api/items/export')).text()
    expect(csvM).toContain('iso-m3')
    expect(csvM).not.toContain('iso-c3')
    const csvC = await (await cdmx.raw('/api/items/export')).text()
    expect(csvC).toContain('iso-c3')
    expect(csvC).not.toContain('iso-m3')

    // El total que muestra el inventario es de cada una.
    const totalC = (await cdmx.get<{ total: number }>('/api/items')).total
    const totalM = (await mty.get<{ total: number }>('/api/items')).total
    const allC = await cdmx.get<{ items: ListRow[] }>('/api/items')
    expect(allC.items.length).toBe(totalC)
    expect(allC.items.every((i) => i.store_id === 'cdmx')).toBe(true)
    const allM = await mty.get<{ items: ListRow[] }>('/api/items')
    expect(allM.items.length).toBe(totalM)
    expect(allM.items.every((i) => i.store_id === 'mty')).toBe(true)
  })

  it('el mismo código puede existir en las dos sucursales sin chocar', async () => {
    const a = await make(cdmx, 'iso-igual')
    const b = await make(mty, 'iso-igual')
    expect(a).not.toBe(b)
    expect((await list(cdmx, 'iso-igual')).items.map((i) => i.id)).toEqual([a])
    expect((await list(mty, 'iso-igual')).items.map((i) => i.id)).toEqual([b])
  })
})
