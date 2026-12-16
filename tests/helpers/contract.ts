import { expect } from 'vitest'
import { Kiosk } from './client'

interface KioskItem { id: number; kind: string; acquisition: string; price_cents: number }

let owner: Kiosk | null = null

/**
 * Un contrato firmado de principio a fin con un vestido por pedido (nunca se
 * aparta). Regresa el folio y el id para seguir trabajando sobre él.
 */
export async function signedContract(
  tablet: Kiosk,
  bride: { name: string; apellido: string; phone: string },
): Promise<{ folio: string; contractId: number; sessionId: number }> {
  const sessionId = (await tablet.post<{ id: number }>('/api/sessions', { device_label: `prueba ${bride.name}` })).id
  const { items } = await tablet.get<{ items: KioskItem[] }>(`/api/items/kiosk?session=${sessionId}`)
  const dress = items.find((i) => i.kind === 'dress' && i.acquisition === 'pedido' && i.price_cents > 0)
  expect(dress).toBeDefined()

  const chosen = await tablet.post<{ contract_id: number; folio: string }>(`/api/sessions/${sessionId}/select`, { item_id: dress?.id })
  await tablet.post(`/api/sessions/${sessionId}/bride`, { ...bride, wedding_date: '2027-10-02' })
  await tablet.post(`/api/sessions/${sessionId}/sheet-printed`)
  await tablet.upload('measurement_sheet', chosen.contract_id)
  await tablet.post(`/api/sessions/${sessionId}/sheet-signed`)
  const quote = await tablet.post<{ offers: { plan: { id: number; name: string } }[] }>(`/api/sessions/${sessionId}/quote`, {})
  const plan = quote.offers.find((o) => o.plan.name === '40/30/30') ?? quote.offers[0]
  await tablet.post(`/api/sessions/${sessionId}/terms`, { plan_id: plan?.plan.id })
  await tablet.post(`/api/sessions/${sessionId}/contract-printed`)
  await tablet.upload('contract', chosen.contract_id)
  await tablet.post(`/api/sessions/${sessionId}/sign`)

  // Firmar descuenta una pieza. Estos contratos son de prueba: se devuelve, para
  // no dejar sin existencias a las demás pruebas que usan el mismo modelo.
  if (!owner) { owner = new Kiosk(); await owner.login('mty', 'owner', '4242') }
  const item = await owner.get<{ item: { quantity: number | null } }>(`/api/items/${dress?.id}`)
  if (item.item.quantity !== null) await owner.patch(`/api/items/${dress?.id}`, { quantity: item.item.quantity + 1 })
  return { folio: chosen.folio, contractId: chosen.contract_id, sessionId }
}
