import { all, one } from './db'
import { centsToMXN } from './money'

/**
 * El historial de la ficha: todo lo que le pasó a la clienta y a su contrato,
 * en orden, de sólo lectura. Se arma al vuelo desde donde ya vive cada hecho —
 * nada se guarda dos veces—:
 *
 *   clienta registrada · contrato firmado · hojas y fotos (medidas, ajustes,
 *   entrega) · pagos y pagos cancelados · accesorios agregados o quitados ·
 *   ajustes de valor con su motivo · puntos · comentarios escritos a mano.
 */

export type TimelineKind =
  | 'client' | 'contract' | 'document' | 'payment' | 'payment_void'
  | 'accessory_add' | 'accessory_remove' | 'adjust' | 'points' | 'comment'

export interface TimelineEntry {
  at: string
  kind: TimelineKind
  text: string
  by: string | null
}

const METHOD: Record<string, string> = { cash: 'en efectivo', transfer: 'por transferencia', points: 'con puntos' }
const DOC: Record<string, string> = {
  measurement_sheet: 'Medidas completadas: hoja de medidas firmada',
  contract: 'Contrato firmado: foto guardada',
  adjustments: 'Ajustes de medidas registrados',
  delivery: 'Vestido entregado: hoja de entrega firmada',
}

function parse(json: string | null): Record<string, unknown> {
  try { return json ? JSON.parse(json) as Record<string, unknown> : {} } catch { return {} }
}

export async function contractTimeline(
  db: D1Database,
  contract: { id: number; folio: string; customer_id: number | null; signed_at: string | null; created_at?: string; plan_name: string | null; total_cents: number; seller_id: number },
): Promise<TimelineEntry[]> {
  const users = new Map((await all<{ id: number; name: string }>(db, `SELECT id, name FROM users`)).map((u) => [u.id, u.name]))
  const who = (id: number | null | undefined) => (id ? users.get(id) ?? null : null)
  const out: TimelineEntry[] = []

  if (contract.customer_id) {
    const customer = await one<{ created_at: string }>(db, `SELECT created_at FROM customers WHERE id = ?`, contract.customer_id)
    if (customer) out.push({ at: customer.created_at, kind: 'client', text: 'Clienta registrada', by: null })
  }

  // El total con el que se firmó: el de hoy menos todo lo que cambió después
  // (ajustes de valor, accesorios agregados después y los que se quitaron y
  // venían desde la firma; uno agregado y luego quitado se anula solo).
  const later = await one<{ adj: number; added: number; removed: number }>(db,
    `SELECT
       (SELECT IFNULL(SUM(delta_cents), 0) FROM contract_adjustments WHERE contract_id = ?1) AS adj,
       (SELECT IFNULL(SUM(price_cents), 0) FROM contract_items WHERE contract_id = ?1 AND added_at IS NOT NULL) AS added,
       (SELECT IFNULL(SUM(json_extract(after, '$.price_cents')), 0) FROM audit_log
         WHERE entity = 'contract' AND entity_id = CAST(?1 AS TEXT) AND action = 'accessory_removed'
           AND IFNULL(json_extract(after, '$.added_later'), 0) = 0) AS removed`,
    contract.id)
  const signedTotal = contract.total_cents - (later?.adj ?? 0) - (later?.added ?? 0) + (later?.removed ?? 0)
  const signedAt = contract.signed_at ?? contract.created_at
  if (signedAt) {
    out.push({
      at: signedAt, kind: 'contract', by: who(contract.seller_id),
      text: `Contrato ${contract.folio} ${contract.signed_at ? 'firmado' : 'registrado'}${contract.plan_name ? ` · plan ${contract.plan_name}` : ''} · total ${centsToMXN(signedTotal)}`,
    })
  }

  for (const f of await all<{ kind: string; created_at: string; uploaded_by: number | null }>(db,
    `SELECT kind, created_at, uploaded_by FROM files WHERE contract_id = ? AND kind IN ('measurement_sheet','contract','adjustments','delivery') ORDER BY created_at`, contract.id)) {
    out.push({ at: f.created_at, kind: 'document', text: DOC[f.kind] ?? f.kind, by: who(f.uploaded_by) })
  }

  for (const p of await all<{ amount_cents: number; method: string; receipt_folio: string | null; collected_by: number; created_at: string; paid_at: string | null; voided_at: string | null; voided_by: number | null; void_reason: string | null }>(db,
    `SELECT amount_cents, method, receipt_folio, collected_by, created_at, paid_at, voided_at, voided_by, void_reason FROM payments WHERE contract_id = ? AND deleted_at IS NULL ORDER BY created_at, id`, contract.id)) {
    const dated = p.paid_at && p.paid_at !== p.created_at.slice(0, 10) ? ` (fecha del pago ${p.paid_at})` : ''
    out.push({
      at: p.created_at, kind: 'payment', by: who(p.collected_by),
      text: `Pago de ${centsToMXN(p.amount_cents)} recibido ${METHOD[p.method] ?? p.method}${p.receipt_folio ? ` · nota ${p.receipt_folio}` : ''}${dated}`,
    })
    if (p.voided_at) {
      out.push({ at: p.voided_at, kind: 'payment_void', by: who(p.voided_by), text: `Pago de ${centsToMXN(p.amount_cents)} cancelado: ${p.void_reason ?? ''}` })
    }
  }

  for (const a of await all<{ at: string; action: string; after: string | null; user_id: number | null }>(db,
    `SELECT at, action, after, user_id FROM audit_log
      WHERE entity = 'contract' AND entity_id = ? AND action IN ('accessory_added','accessory_removed') ORDER BY at, id`, String(contract.id))) {
    const after = parse(a.after)
    const what = String(after.description ?? after.item ?? 'accesorio')
    const price = typeof after.price_cents === 'number' ? ` · ${centsToMXN(after.price_cents)}` : ''
    out.push({
      at: a.at, by: who(a.user_id),
      kind: a.action === 'accessory_added' ? 'accessory_add' : 'accessory_remove',
      text: `${a.action === 'accessory_added' ? 'Accesorio agregado' : 'Accesorio quitado'}: ${what}${price}`,
    })
  }

  for (const a of await all<{ delta_cents: number; reason: string; total_before_cents: number; total_after_cents: number; created_at: string; created_by: number }>(db,
    `SELECT delta_cents, reason, total_before_cents, total_after_cents, created_at, created_by FROM contract_adjustments WHERE contract_id = ? ORDER BY created_at, id`, contract.id)) {
    out.push({
      at: a.created_at, kind: 'adjust', by: who(a.created_by),
      text: `Valor del contrato ${a.delta_cents > 0 ? '+' : '−'}${centsToMXN(Math.abs(a.delta_cents))} (de ${centsToMXN(a.total_before_cents)} a ${centsToMXN(a.total_after_cents)}): ${a.reason}`,
    })
  }

  if (contract.customer_id) {
    for (const p of await all<{ points: number; kind: string; reason: string; created_at: string; created_by: number }>(db,
      `SELECT points, kind, reason, created_at, created_by FROM customer_points WHERE customer_id = ? AND kind <> 'payment' ORDER BY created_at, id`, contract.customer_id)) {
      const n = Math.abs(p.points).toLocaleString('es-MX')
      out.push({
        at: p.created_at, kind: 'points', by: who(p.created_by),
        text: p.kind === 'payment_void' ? `${n} puntos devueltos` : `${p.points > 0 ? 'Se sumaron' : 'Se restaron'} ${n} puntos: ${p.reason}`,
      })
    }
  }

  for (const c of await all<{ body: string; created_at: string; created_by: number }>(db,
    `SELECT body, created_at, created_by FROM contract_comments WHERE contract_id = ? ORDER BY created_at, id`, contract.id)) {
    out.push({ at: c.created_at, kind: 'comment', text: c.body, by: who(c.created_by) })
  }

  // Lo más reciente arriba; a igual hora, en el orden en que se armó.
  return out.map((e, i) => ({ e, i })).sort((a, b) => b.e.at.localeCompare(a.e.at) || b.i - a.i).map(({ e }) => e)
}
