import { all, one } from './db'
import { centsToMXN } from './money'
import { isCard } from './lines'

/**
 * El historial de la ficha: todo lo que le pasó a la clienta y a su contrato,
 * en orden, de sólo lectura. Se arma al vuelo desde donde ya vive cada hecho —
 * nada se guarda dos veces—:
 *
 *   clienta registrada · contrato firmado · hojas y fotos (medidas, ajustes,
 *   entrega) · avance del vestido · pagos y pagos cancelados · renglones
 *   agregados, editados o quitados · cambios al plan y a sus datos ·
 *   ajustes de valor con su motivo · puntos · comentarios escritos a mano.
 */

export type TimelineKind =
  | 'client' | 'contract' | 'document' | 'payment' | 'payment_void'
  | 'accessory_add' | 'accessory_remove' | 'line_edit' | 'plan' | 'progress' | 'data' | 'adjust' | 'points' | 'comment'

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
  contract: { id: number; folio: string; session_id: number | null; imported: number; customer_id: number | null; signed_at: string | null; created_at?: string; plan_name: string | null; total_cents: number; signed_total_cents: number | null; seller_id: number },
): Promise<TimelineEntry[]> {
  const users = new Map((await all<{ id: number; name: string }>(db, `SELECT id, name FROM users`)).map((u) => [u.id, u.name]))
  const who = (id: number | null | undefined) => (id ? users.get(id) ?? null : null)
  const out: TimelineEntry[] = []

  if (contract.customer_id) {
    const customer = await one<{ created_at: string }>(db, `SELECT created_at FROM customers WHERE id = ?`, contract.customer_id)
    if (customer) out.push({ at: customer.created_at, kind: 'client', text: 'Clienta registrada', by: null })
  }

  const signedTotal = contract.signed_total_cents ?? contract.total_cents
  // El que se lleva en la ficha no se firma en un momento: se registra, y cada
  // cosa que se le agrega ya sale en su propio renglón.
  const card = isCard(contract) && contract.signed_total_cents === null
  const signedAt = card ? contract.created_at : contract.signed_at ?? contract.created_at
  if (signedAt) {
    out.push({
      at: signedAt, kind: 'contract', by: who(contract.seller_id),
      text: card ? `Contrato ${contract.folio} registrado` : `Contrato ${contract.folio} ${contract.signed_at ? 'firmado' : 'registrado'}${contract.plan_name ? ` · ${contract.plan_name}` : ''} · total ${centsToMXN(signedTotal)}`,
    })
  }

  for (const f of await all<{ kind: string; label: string | null; created_at: string; uploaded_by: number | null }>(db,
    `SELECT kind, label, created_at, uploaded_by FROM files f WHERE contract_id = ? AND kind IN ('measurement_sheet','contract','adjustments','delivery')
        AND NOT EXISTS (SELECT 1 FROM contract_item_files cf WHERE cf.file_id = f.id) ORDER BY created_at`, contract.id)) {
    out.push({ at: f.created_at, kind: 'document', text: f.label ? `Documento guardado: ${f.label}` : (DOC[f.kind] ?? f.kind), by: who(f.uploaded_by) })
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

  for (const a of await all<{ at: string; entity: string; action: string; before: string | null; after: string | null; user_id: number | null }>(db,
    `SELECT at, entity, action, before, after, user_id FROM audit_log
      WHERE (entity = 'contract' AND entity_id = ?
             AND action IN ('accessory_added','accessory_removed','line_added','line_removed','line_edited','plan','progress'))
         OR (entity = 'customer' AND entity_id = ? AND action IN ('update','status'))
      ORDER BY at, id`, String(contract.id), String(contract.customer_id ?? ''))) {
    const after = parse(a.after)
    const before = parse(a.before)
    const by = who(a.user_id)
    const what = String(after.description ?? after.item ?? 'renglón')
    const price = typeof after.price_cents === 'number' ? ` · ${centsToMXN(after.price_cents)}` : ''
    if (a.entity === 'customer') {
      out.push({ at: a.at, by, kind: 'data', text: a.action === 'status'
        ? `Estado: ${after.status ? `«${String(after.status)}»` : 'sin estado'}`
        : `Datos de la clienta actualizados${after.changes ? `: ${String(after.changes)}` : ''}` })
    } else if (a.action === 'accessory_added' || a.action === 'line_added') {
      out.push({ at: a.at, by, kind: 'accessory_add', text: `Agregado: ${what}${price}` })
    } else if (a.action === 'accessory_removed' || a.action === 'line_removed') {
      out.push({ at: a.at, by, kind: 'accessory_remove', text: `Quitado: ${what}${price}` })
    } else if (a.action === 'line_edited') {
      const from = typeof before.price_cents === 'number' && before.price_cents !== after.price_cents ? ` (antes ${centsToMXN(before.price_cents)})` : ''
      out.push({ at: a.at, by, kind: 'line_edit', text: `Editado: ${what}${price}${from}` })
    } else if (a.action === 'plan') {
      out.push({ at: a.at, by, kind: 'plan', text: `Plan de pago cambiado: ${String(after.summary ?? '')}` })
    } else {
      out.push({ at: a.at, by, kind: 'progress', text: String(after.label ?? '') })
    }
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
