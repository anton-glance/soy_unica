import { all, one, stmt } from './db'
import { auditStmt } from './audit'
import { badRequest, conflict, notFound } from './errors'
import { centsToMXN } from './money'
import { nowIso } from './dates'
import { paidCents, rescheduleStmts } from './contractMoney'
import type { Session } from './env'

/**
 * Los renglones de un contrato: lo que la clienta se lleva o se le cobra. Todo
 * lo que se agrega se le cobra a ella y mueve el total y su plan de pago.
 *
 *   item        algo del inventario (al vender se descuenta uno)
 *   shipping    envío
 *   alteration  ajuste del vestido: qué hay que hacer, fotos y costo
 *   other       cualquier otro concepto
 */
export const LINE_INPUT_KINDS = ['item', 'shipping', 'alteration', 'other'] as const
export type LineInputKind = (typeof LINE_INPUT_KINDS)[number]

const DEFAULT_NAME: Record<Exclude<LineInputKind, 'item'>, string> = {
  shipping: 'Envío', alteration: 'Ajuste del vestido', other: '',
}

export interface LineRow {
  id: number; item_id: number | null; description: string; price_cents: number
  line_kind: string; added_at: string | null; note: string | null
}

export interface LineBody {
  kind?: string; item_id?: number; description?: string; price_cents?: number; note?: string | null; file_ids?: string[]
}

interface ContractRef { id: number; folio: string; status: string; total_cents: number; session_id: number | null; imported: number; customer_id: number | null; signed_total_cents: number | null }

/** El contrato que se lleva en la ficha de la clienta, sin sesión de venta. Nace activo. */
export const isCard = (c: { session_id: number | null; imported: number }): boolean => c.session_id === null && c.imported === 0

const EDITABLE = ['draft', 'active', 'paid', 'delivered']

/**
 * Vender siempre descuenta uno, haya o no haya. En blanco cuenta como cero.
 * Con `draftId` sólo descuenta mientras ese contrato siga en borrador.
 */
export function sellOneStmt(db: D1Database, itemId: number, now: string, draftId?: number): D1PreparedStatement {
  const sql = `UPDATE items SET quantity = IFNULL(quantity, 0) - 1, updated_at = ? WHERE id = ?`
  return draftId === undefined
    ? stmt(db, sql, now, itemId)
    : stmt(db, `${sql} AND EXISTS (SELECT 1 FROM contracts WHERE id = ? AND status = 'draft')`, now, itemId, draftId)
}

function assertEditable(contract: ContractRef): void {
  if (!EDITABLE.includes(contract.status)) throw conflict('Ese contrato ya no está vigente: no se le puede cambiar nada.')
}

function readPrice(value: unknown): number {
  const cents = Math.trunc(Number(value ?? 0))
  if (!Number.isFinite(cents) || cents < 0) throw badRequest('El precio no puede ser negativo.')
  return cents
}

/** Un total nuevo nunca queda debajo de lo ya pagado: primero se cancela el abono. */
export async function assertCoversPaid(db: D1Database, contractId: number, newTotal: number): Promise<void> {
  if (newTotal < 0) throw badRequest('El total del contrato no puede quedar en negativo. Si le bajaste el valor con «Ajustar», primero súbelo.')
  const paid = await paidCents(db, contractId)
  if (newTotal < paid) {
    throw conflict(`Ya pagó ${centsToMXN(paid)}: el total no puede quedar debajo de eso. Si hay que devolver dinero, primero cancela el abono.`, 'below_paid')
  }
}

/** Las fotos del renglón: sólo sueltas o ya de este mismo contrato. */
async function checkFiles(db: D1Database, store: string, contractId: number, raw: unknown): Promise<string[]> {
  const ids = [...new Set((Array.isArray(raw) ? raw : []).filter((x): x is string => typeof x === 'string' && x !== ''))]
  if (ids.length === 0) return []
  const found = await all<{ id: string }>(
    db,
    `SELECT id FROM files WHERE store_id = ? AND (contract_id IS NULL OR contract_id = ?) AND id IN (${ids.map(() => '?').join(',')})`,
    store, contractId, ...ids)
  if (found.length !== ids.length) throw notFound('Alguna de las fotos ya no existe. Vuelve a tomarla.')
  return ids
}

function attachStmts(db: D1Database, contractId: number, ids: string[], lineIdSql: string): D1PreparedStatement[] {
  return ids.flatMap((id) => [
    stmt(db, `INSERT OR IGNORE INTO contract_item_files (contract_item_id, file_id) VALUES (${lineIdSql}, ?)`, id),
    stmt(db, `UPDATE files SET contract_id = ? WHERE id = ?`, contractId, id),
  ])
}

export async function loadLine(db: D1Database, contractId: number, lineId: number): Promise<LineRow> {
  const line = await one<LineRow>(
    db, `SELECT id, item_id, description, price_cents, line_kind, added_at, note FROM contract_items WHERE id = ? AND contract_id = ?`, lineId, contractId)
  if (!line) throw notFound('Ese renglón no está en este contrato.')
  return line
}

const totalStmts = (db: D1Database, contractId: number, delta: number, now: string) => [
  stmt(db,
    `UPDATE contracts SET total_cents = total_cents + ?1, list_total_cents = MAX(0, list_total_cents + ?1), updated_at = ?2 WHERE id = ?3`,
    delta, now, contractId),
  // Si el contrato ya se había impreso sin firmar, ese papel dejó de valer.
  stmt(db, `UPDATE kiosk_sessions SET stage = 'terms' WHERE contract_id = ? AND stage = 'contract_printed'`, contractId),
]

async function hasDress(db: D1Database, contractId: number): Promise<boolean> {
  return (await one(db, `SELECT 1 FROM contract_items WHERE contract_id = ? AND line_kind = 'dress' LIMIT 1`, contractId)) !== null
}

export async function addLine(db: D1Database, session: Session, contract: ContractRef, body: LineBody): Promise<void> {
  assertEditable(contract)
  const kind = body.kind as LineInputKind
  if (!LINE_INPUT_KINDS.includes(kind)) throw badRequest('Escoge qué quieres agregar.')
  const draft = contract.status === 'draft'
  const card = isCard(contract)
  const now = nowIso()
  const note = String(body.note ?? '').trim().slice(0, 2000) || null

  let itemId: number | null = null
  let lineKind: string = kind
  let description = String(body.description ?? '').trim().slice(0, 200)
  let price = readPrice(body.price_cents)
  if (kind === 'item') {
    const item = await one<{ id: number; code: string; name: string; kind: string; price_cents: number }>(
      db, `SELECT id, code, name, kind, price_cents FROM items WHERE id = ? AND store_id = ? AND deleted_at IS NULL`, Number(body.item_id), session.store)
    if (!item) throw notFound('No se encontró ese artículo.')
    itemId = item.id
    // En la ficha, el primer vestido es «el vestido» del contrato: el que
    // sale en la hoja de medidas y en el texto. Los demás van como un renglón más.
    lineKind = card && item.kind === 'dress' && !(await hasDress(db, contract.id)) ? 'dress' : 'accessory'
    description = `${item.name} (${item.code})`
    // Sin precio en el inventario, vale el que se escribió aquí (o cero).
    if (item.price_cents > 0) price = item.price_cents
  } else {
    description ||= DEFAULT_NAME[kind]
    if (!description) throw badRequest('Escribe qué se está cobrando.')
    if (kind === 'alteration' && !note) throw badRequest('Escribe qué hay que ajustarle al vestido.')
  }
  const files = await checkFiles(db, session.store, contract.id, body.file_ids)

  // D1 escribe de uno en uno: dentro del batch, el renglón recién insertado es
  // el `MAX(id)` de este contrato.
  const lineIdSql = `(SELECT MAX(id) FROM contract_items WHERE contract_id = ${Number(contract.id)})`
  await db.batch([
    // En un borrador todavía no se vende nada: eso pasa al firmar.
    ...(itemId !== null && !draft ? [sellOneStmt(db, itemId, now)] : []),
    stmt(db,
      `INSERT INTO contract_items (contract_id, item_id, description, price_cents, line_kind, sort, added_at, note)
       SELECT ?1, ?2, ?3, ?4, ?5, IFNULL(MAX(sort), 0) + 1, ?6, ?7 FROM contract_items WHERE contract_id = ?1`,
      contract.id, itemId, description, price, lineKind, draft || card ? null : now, note),
    ...attachStmts(db, contract.id, files, lineIdSql),
    ...totalStmts(db, contract.id, price, now),
    ...(await rescheduleStmts(db, contract.id, contract.total_cents + price)),
    // Con lo primero que se le cobra, la ficha ya cuenta como venta.
    ...(card ? cardSaleStmts(db, contract, session.userId, session.store, now) : []),
    ...(draft ? [] : [auditStmt(db, { session, entity: 'contract', entityId: contract.id, action: 'line_added', after: { kind: lineKind, description, price_cents: price, note } })]),
  ])
}

export async function editLine(db: D1Database, session: Session, contract: ContractRef, lineId: number, body: LineBody): Promise<string[]> {
  assertEditable(contract)
  const line = await loadLine(db, contract.id, lineId)
  const price = body.price_cents === undefined ? line.price_cents : readPrice(body.price_cents)
  // El nombre de algo del inventario es el del inventario; lo demás se reescribe.
  const description = line.item_id !== null || body.description === undefined
    ? line.description : String(body.description).trim().slice(0, 200)
  if (!description) throw badRequest('Escribe qué se está cobrando.')
  const note = body.note === undefined ? line.note : String(body.note ?? '').trim().slice(0, 2000) || null
  if (line.line_kind === 'alteration' && !note) throw badRequest('Escribe qué hay que ajustarle al vestido.')

  const delta = price - line.price_cents
  if (delta < 0) await assertCoversPaid(db, contract.id, contract.total_cents + delta)

  const before = (await all<{ file_id: string }>(db, `SELECT file_id FROM contract_item_files WHERE contract_item_id = ?`, line.id)).map((f) => f.file_id)
  const files = body.file_ids === undefined ? before : await checkFiles(db, session.store, contract.id, body.file_ids)
  const gone = before.filter((id) => !files.includes(id))
  const now = nowIso()
  await db.batch([
    stmt(db, `UPDATE contract_items SET description = ?, price_cents = ?, note = ? WHERE id = ?`, description, price, note, line.id),
    ...detachStmts(db, line.id, gone),
    ...attachStmts(db, contract.id, files.filter((id) => !before.includes(id)), String(Number(line.id))),
    ...(delta !== 0 ? [...totalStmts(db, contract.id, delta, now), ...(await rescheduleStmts(db, contract.id, contract.total_cents + delta))] : []),
    ...(contract.status === 'draft' ? [] : [auditStmt(db, { session, entity: 'contract', entityId: contract.id, action: 'line_edited',
      before: { description: line.description, price_cents: line.price_cents, note: line.note }, after: { description, price_cents: price, note } })]),
  ])
  return gone
}

/**
 * Quitar un renglón baja el total y el plan. La pieza NO regresa al
 * inventario: sumar existencias es siempre a mano.
 */
export async function removeLine(db: D1Database, session: Session, contract: ContractRef, lineId: number): Promise<string[]> {
  assertEditable(contract)
  const line = await loadLine(db, contract.id, lineId)
  if (line.line_kind === 'dress' && !isCard(contract)) throw badRequest('El vestido del contrato no se puede quitar.')
  await assertCoversPaid(db, contract.id, contract.total_cents - line.price_cents)
  const files = (await all<{ file_id: string }>(db, `SELECT file_id FROM contract_item_files WHERE contract_item_id = ?`, line.id)).map((f) => f.file_id)
  const now = nowIso()
  await db.batch([
    ...detachStmts(db, line.id, files),
    stmt(db, `DELETE FROM contract_items WHERE id = ?`, line.id),
    // Si había otro vestido, ese pasa a ser el del contrato.
    ...(line.line_kind === 'dress' ? [stmt(db,
      `UPDATE contract_items SET line_kind = 'dress' WHERE id = (
         SELECT ci.id FROM contract_items ci JOIN items i ON i.id = ci.item_id
          WHERE ci.contract_id = ? AND i.kind = 'dress' ORDER BY ci.sort, ci.id LIMIT 1)`, contract.id)] : []),
    ...totalStmts(db, contract.id, -line.price_cents, now),
    ...(await rescheduleStmts(db, contract.id, contract.total_cents - line.price_cents)),
    ...(isCard(contract) ? cardUnsaleStmts(db, contract) : []),
    ...(contract.status === 'draft' ? [] : [auditStmt(db, { session, entity: 'contract', entityId: contract.id, action: 'line_removed',
      after: { kind: line.line_kind, description: line.description, price_cents: line.price_cents, note: line.note } })]),
  ])
  return files
}

/** Suelta fotos de un renglón; quien llama las borra con `deleteIfUnlinked`. */
function detachStmts(db: D1Database, lineId: number, ids: string[]): D1PreparedStatement[] {
  return ids.flatMap((id) => [
    stmt(db, `DELETE FROM contract_item_files WHERE contract_item_id = ? AND file_id = ?`, lineId, id),
    stmt(db, `UPDATE files SET contract_id = NULL WHERE id = ?`, id),
  ])
}

/**
 * Los reportes cuentan las ventas por sesión. Lo que se vende desde la ficha no
 * pasó por ninguna, así que deja la suya, ya cerrada y ganada, con el primer
 * cobro; después sólo se le suman los artículos nuevos. Va después de escribir
 * el renglón. Repetirlo no duplica nada.
 */
export function cardSaleStmts(db: D1Database, contract: { id: number; folio: string }, userId: number, store: string, now: string): D1PreparedStatement[] {
  const its = `(SELECT id FROM kiosk_sessions WHERE contract_id = ${Number(contract.id)})`
  return [
    stmt(db,
      `INSERT INTO kiosk_sessions (store_id, device_label, opened_by, opened_at, stage, closed_at_stage, closed_at, outcome, reason, customer_id, contract_id)
       SELECT ?, 'Ficha de la clienta', ?, ?, 'closed', 'signed', ?, 'won', 'Venta desde la ficha', customer_id, id
         FROM contracts WHERE id = ? AND NOT EXISTS (SELECT 1 FROM kiosk_sessions k WHERE k.contract_id = contracts.id)`,
      store, userId, now, now, contract.id),
    stmt(db,
      `INSERT INTO session_events (session_id, stage, detail)
       SELECT k.id, 'signed', ? FROM kiosk_sessions k WHERE k.contract_id = ? AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id = k.id)`,
      `${contract.folio} · desde la ficha`, contract.id),
    stmt(db, `UPDATE contracts SET signed_at = ? WHERE id = ? AND signed_at IS NULL`, now, contract.id),
    stmt(db,
      `INSERT OR IGNORE INTO session_selections (session_id, item_id, line_kind)
       SELECT ${its}, item_id, line_kind FROM contract_items WHERE contract_id = ? AND item_id IS NOT NULL ORDER BY sort`, contract.id),
  ]
}

/** Lo que se quitó de la ficha sale del reporte; si ya no queda nada, tampoco hay venta. */
function cardUnsaleStmts(db: D1Database, contract: ContractRef): D1PreparedStatement[] {
  const its = `(SELECT id FROM kiosk_sessions WHERE contract_id = ${Number(contract.id)})`
  const empty = `(SELECT total_cents FROM contracts WHERE id = ${Number(contract.id)}) = 0
     AND NOT EXISTS (SELECT 1 FROM contract_items WHERE contract_id = ${Number(contract.id)})`
  return [
    stmt(db, `DELETE FROM session_selections WHERE session_id = ${its}`),
    stmt(db,
      `INSERT OR IGNORE INTO session_selections (session_id, item_id, line_kind)
       SELECT ${its}, item_id, line_kind FROM contract_items WHERE contract_id = ? AND item_id IS NOT NULL ORDER BY sort`, contract.id),
    // Una que sí se firmó antes, con su foto, se queda como estaba.
    ...(contract.signed_total_cents === null ? [
      stmt(db, `DELETE FROM session_events WHERE session_id = ${its} AND ${empty}`),
      stmt(db, `UPDATE contracts SET signed_at = NULL WHERE id = ? AND ${empty}`, contract.id),
      stmt(db, `DELETE FROM kiosk_sessions WHERE contract_id = ? AND ${empty}`, contract.id),
    ] : []),
  ]
}

/**
 * Las fichas que quedaron en borrador de cuando había que activarlas: al
 * abrirlas pasan a activas y descuentan lo que ya llevaban, una sola vez (todo
 * va en un lote y sólo si sigue en borrador).
 */
export async function activateCard(db: D1Database, contract: ContractRef & { seller_id: number; store_id: string }): Promise<void> {
  const now = nowIso()
  const lines = await all<{ item_id: number | null }>(db, `SELECT item_id FROM contract_items WHERE contract_id = ?`, contract.id)
  await db.batch([
    ...lines.flatMap((l) => (l.item_id === null ? [] : [sellOneStmt(db, l.item_id, now, contract.id)])),
    stmt(db,
      `INSERT INTO audit_log (user_id, store_id, entity, entity_id, action, before, after)
       SELECT ?, ?, 'contract', ?, 'active', '{"status":"draft"}', '{"status":"active"}' FROM contracts WHERE id = ? AND status = 'draft'`,
      contract.seller_id, contract.store_id, String(contract.id), contract.id),
    stmt(db, `UPDATE contracts SET status = 'active', updated_at = ? WHERE id = ? AND status = 'draft'`, now, contract.id),
    ...(lines.length > 0 || contract.total_cents > 0 ? cardSaleStmts(db, contract, contract.seller_id, contract.store_id, now) : []),
  ])
}
