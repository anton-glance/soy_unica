import { beforeAll, describe, expect, it } from 'vitest'
import { Kiosk } from './helpers/client'
import { signedContract } from './helpers/contract'

/**
 * El bote de basura de la dueña: el registro deja de verse y de contar en
 * cualquier total, pero no se borra de la base (sigue en «Datos originales»
 * del respaldo, con `deleted_at`).
 */

const owner = new Kiosk()
const seller = new Kiosk()
const today = new Date().toISOString().slice(0, 10)

interface Raw { id: number; deleted_at: string | null }
const raw = async (table: string) => (await owner.get<{ rows: Raw[] }>(`/api/export/rows/${table}?limit=1000`)).rows

beforeAll(async () => {
  await owner.login('mty', 'owner', '4242')
  await seller.login('mty', 'seller', '1111')
})

describe('quitar sin borrar', () => {
  it('sólo la dueña', async () => {
    const { id } = await owner.post<{ id: number }>('/api/expenses', { amount_cents: 1000, spent_at: today, category: 'Renta' })
    expect((await seller.refusal(`/api/expenses/${id}`, undefined, 'DELETE')).status).toBe(403)
  })

  it('un gasto deja de verse y de sumar, y sigue en la base', async () => {
    const { id } = await owner.post<{ id: number }>('/api/expenses', { amount_cents: 77_700, spent_at: today, category: 'Renta' })
    const before = await owner.get<{ total_cents: number; expenses: { id: number }[] }>(`/api/expenses/period?from=${today}&to=${today}`)
    expect(before.expenses.some((e) => e.id === id)).toBe(true)

    await owner.raw(`/api/expenses/${id}`, { method: 'DELETE' })
    const after = await owner.get<{ total_cents: number; expenses: { id: number }[] }>(`/api/expenses/period?from=${today}&to=${today}`)
    expect(after.expenses.some((e) => e.id === id)).toBe(false)
    expect(after.total_cents).toBe(before.total_cents - 77_700)
    expect((await raw('expenses')).find((r) => r.id === id)?.deleted_at).toBeTruthy()
  })

  it('un pago deja de verse y deja de contar en el saldo', async () => {
    const { folio, contractId } = await signedContract(seller, { name: 'Quitar', apellido: 'Pago', phone: '8110001501' })
    const fileId = await seller.upload('receipt', contractId)
    const { payment_id } = await seller.post<{ payment_id: number }>('/api/payments', { folio, amount_cents: 200_000, method: 'cash', file_ids: [fileId] })
    expect((await owner.get<{ ledger: { paid_cents: number } }>(`/api/contracts/${folio}`)).ledger.paid_cents).toBe(200_000)

    await owner.raw(`/api/payments/${payment_id}`, { method: 'DELETE' })
    const detail = await owner.get<{ ledger: { paid_cents: number }; payments: { id: number }[] }>(`/api/contracts/${folio}`)
    expect(detail.ledger.paid_cents).toBe(0)
    expect(detail.payments.some((p) => p.id === payment_id)).toBe(false)
    const list = await owner.get<{ payments: { id: number }[] }>(`/api/payments?from=${today}&to=${today}`)
    expect(list.payments.some((p) => p.id === payment_id)).toBe(false)
    expect((await raw('payments')).find((r) => r.id === payment_id)?.deleted_at).toBeTruthy()
  })

  it('un artículo deja el inventario y su código se puede volver a usar', async () => {
    const created = await owner.post<{ id: number }>('/api/items', {
      code: 'borrar-01', name: 'Para quitar', kind: 'otros', acquisition: 'unidad', condition: 'nuevo', price_cents: 50_000, quantity: 1,
    })
    await owner.raw(`/api/items/${created.id}`, { method: 'DELETE' })
    const { items } = await owner.get<{ items: { id: number }[] }>('/api/items?q=borrar-01')
    expect(items.some((i) => i.id === created.id)).toBe(false)
    expect((await owner.refusal(`/api/items/${created.id}`, undefined, 'GET')).status).toBe(404)
    // El código quedó libre.
    await owner.post('/api/items', { code: 'borrar-01', name: 'Otro', kind: 'otros', acquisition: 'unidad', condition: 'nuevo', price_cents: 50_000, quantity: 1 })
    expect((await raw('items')).find((r) => r.id === created.id)?.deleted_at).toBeTruthy()
  })

  it('una clienta se va con sus contratos y sus pagos', async () => {
    const { folio, contractId } = await signedContract(seller, { name: 'Quitar', apellido: 'Clienta', phone: '8110001502' })
    const fileId = await seller.upload('receipt', contractId)
    await seller.post('/api/payments', { folio, amount_cents: 300_000, method: 'cash', file_ids: [fileId] })
    const before = await owner.get<{ total_cents: number }>(`/api/payments?from=${today}&to=${today}`)
    const detail = await owner.get<{ customer: { id: number } }>(`/api/contracts/${folio}`)

    await owner.raw(`/api/clients/${detail.customer.id}`, { method: 'DELETE' })
    const { results } = await owner.get<{ results: { customer_id: number }[] }>('/api/clients?q=Quitar Clienta')
    expect(results.some((r) => r.customer_id === detail.customer.id)).toBe(false)
    expect((await owner.refusal(`/api/contracts/${folio}`, undefined, 'GET')).status).toBe(404)
    const after = await owner.get<{ total_cents: number }>(`/api/payments?from=${today}&to=${today}`)
    expect(after.total_cents).toBe(before.total_cents - 300_000)
    expect((await raw('customers')).find((r) => r.id === detail.customer.id)?.deleted_at).toBeTruthy()
  })
})
