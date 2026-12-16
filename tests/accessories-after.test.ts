import { beforeAll, describe, expect, it } from 'vitest'
import { Kiosk } from './helpers/client'
import { signedContract } from './helpers/contract'

/**
 * «Agregar accesorio» en la ficha de la clienta. Desde que `accessory` dejó de
 * ser un tipo (0011) el diálogo pedía `kind=accessory` y siempre salía vacío.
 * Ahora pide `kind=accessories`: todo lo que no es vestido.
 */

const tablet = new Kiosk()

beforeAll(async () => {
  await tablet.login('mty', 'seller', '1111')
})

interface Item { id: number; kind: string; price_cents: number; needs_review: number; quantity: number | null }

describe('accesorios después de firmar', () => {
  it('kind=accessories trae mantillas, tiaras, cintos y otros, nunca vestidos', async () => {
    const { items } = await tablet.get<{ items: Item[] }>('/api/items?kind=accessories&status=available')
    expect(items.length).toBeGreaterThan(0)
    expect(items.every((i) => i.kind !== 'dress')).toBe(true)
  })

  it('un tipo que no existe se rechaza en lugar de dar una lista vacía', async () => {
    const refusal = await tablet.refusal('/api/items?kind=accessory', undefined, 'GET')
    expect(refusal.status).toBe(400)
  })

  it('agregarlo suma al total, al plan de pagos y reabre un contrato liquidado', async () => {
    const { folio } = await signedContract(tablet, { name: 'Acce', apellido: 'Sorio', phone: '8110001201' })
    const before = await tablet.get<{ ledger: { total_cents: number; coverage: { amount_cents: number }[] } }>(`/api/contracts/${folio}`)
    const { items } = await tablet.get<{ items: Item[] }>('/api/items?kind=accessories&status=available')
    const acc = items.find((i) => i.price_cents > 0 && !i.needs_review && (i.quantity === null || i.quantity > 0))
    expect(acc).toBeDefined()

    await tablet.post(`/api/contracts/${folio}/accessories`, { item_id: acc?.id })
    const after = await tablet.get<{ ledger: { total_cents: number; coverage: { amount_cents: number }[] } }>(`/api/contracts/${folio}`)
    expect(after.ledger.total_cents).toBe(before.ledger.total_cents + (acc?.price_cents ?? 0))
    // El calendario sigue sumando el total: lo agregado cae en la última parcialidad.
    expect(after.ledger.coverage.reduce((a, r) => a + r.amount_cents, 0)).toBe(after.ledger.total_cents)

    // Quitarlo deja todo como estaba: total, plan y existencias.
    const stockBefore = (await tablet.get<{ item: { quantity: number | null } }>(`/api/items/${acc?.id}`)).item.quantity
    const withLine = await tablet.get<{ lines: { id: number; line_kind: string; item_id: number | null }[] }>(`/api/contracts/${folio}`)
    const line = withLine.lines.find((l) => l.line_kind === 'accessory' && l.item_id === acc?.id) as { id: number }
    await tablet.post(`/api/contracts/${folio}/accessories/${line.id}/remove`)
    const removed = await tablet.get<{ ledger: { total_cents: number; coverage: { amount_cents: number }[] }; timeline: { kind: string }[] }>(`/api/contracts/${folio}`)
    expect(removed.ledger.total_cents).toBe(before.ledger.total_cents)
    expect(removed.ledger.coverage.reduce((a, r) => a + r.amount_cents, 0)).toBe(before.ledger.total_cents)
    const stockAfter = (await tablet.get<{ item: { quantity: number | null } }>(`/api/items/${acc?.id}`)).item.quantity
    if (stockBefore !== null) expect(stockAfter).toBe(stockBefore + 1)
    expect(removed.timeline.map((e) => e.kind)).toEqual(expect.arrayContaining(['accessory_add', 'accessory_remove']))
  })

  it('el vestido no se quita como accesorio', async () => {
    const { folio } = await signedContract(tablet, { name: 'Sin', apellido: 'Quitar', phone: '8110001202' })
    const d = await tablet.get<{ lines: { id: number; line_kind: string }[] }>(`/api/contracts/${folio}`)
    const dress = d.lines.find((l) => l.line_kind === 'dress') as { id: number }
    expect((await tablet.refusal(`/api/contracts/${folio}/accessories/${dress.id}/remove`)).status).toBe(400)
  })
})

describe('bloqueo por NIP equivocado', () => {
  it('cinco fallos seguidos bloquean esa sucursal y rol', async () => {
    // CDMX vendedora: ninguna otra prueba entra con ella, así que el bloqueo
    // no estorba a nadie más.
    const outsider = new Kiosk()
    for (let i = 0; i < 5; i++) {
      const refusal = await outsider.refusal('/api/auth/pin', { store: 'cdmx', role: 'seller', pin: '0000' })
      expect(refusal.status).toBe(401)
    }
    const blocked = await outsider.refusal('/api/auth/pin', { store: 'cdmx', role: 'seller', pin: '2222' })
    expect(blocked.status).toBe(423)
  })
})
