import { Hono } from 'hono'
import { readJson } from '../lib/http'
import type { AppEnv } from '../lib/env'
import { all, one, run, stmt } from '../lib/db'
import { auditStmt } from '../lib/audit'
import { badRequest, conflict, forbidden, notFound } from '../lib/errors'
import { requireOwner } from '../lib/auth'
import { canTransition, deriveStatus, reviewFields, type ItemAction, type ItemStatus } from '../lib/items'
import { balanceOf } from '../lib/payments'
import { nowIso, todayISO } from '../lib/dates'
import { csvResponse, toCsv } from '../lib/csv'
import { deleteIfUnlinked } from '../lib/files'

const app = new Hono<AppEnv>()

export type ItemKind = 'dress' | 'mantilla' | 'tiara' | 'cinto' | 'otros'
const KINDS: ItemKind[] = ['dress', 'mantilla', 'tiara', 'cinto', 'otros']

export interface ItemRow {
  id: number
  needs_review: number
  review_fields: string | null
  store_id: string
  code: string
  kind: ItemKind
  acquisition: 'unidad' | 'pedido'
  condition: string
  name: string
  brand: string | null
  size: string | null
  cut: string | null
  color: string | null
  cost_cents: number
  price_cents: number
  // Cuántos hay. NULL = todavía no se cuenta (así entra lo importado del
  // sitio). Con un número, ese número manda: cada venta firmada descuenta uno
  // y en cero se apaga. Aplica igual a un vestido que a un accesorio.
  quantity: number | null
  status: ItemStatus
  location: string | null
  notes: string | null
  intake_date: string | null
  // Última vez que cambió un dato del artículo (lo mantienen los triggers de la
  // migración 0014; no lo mueve que alguien lo esté viendo).
  modified_at: string | null
  held_by_session: number | null
  contract_id: number | null
  tailoring_started_at: string | null
  tailoring_done_at: string | null
  ready_notified_at: string | null
  delivered_at: string | null
}

/** Las vendedoras no ven el costo ni los vestidos ya entregados. */
function forRole<T extends { cost_cents?: number }>(row: T, role: string): T {
  if (role === 'owner') return row
  const copy = { ...row }
  delete copy.cost_cents
  return copy
}

/**
 * Lo que no lleva cantidad no se está contando y nunca se apaga por esto (lo
 * puede apagar su `status`, que es otra cosa). Lo que sí la lleva se apaga al
 * llegar a cero.
 */
function isAvailable(item: { quantity: number | null }): boolean {
  return item.quantity === null || item.quantity > 0
}

/** El mismo criterio que `isAvailable`, para filtrar y contar en SQL. */
const UNAVAILABLE = 'quantity IS NOT NULL AND quantity <= 0'

/**
 * Recomputes `needs_review` from what the row actually holds. Called after
 * every write that can fill one of the gaps; never set by hand.
 */
export async function markReview(db: D1Database, id: number): Promise<string[]> {
  const item = await one<ItemRow>(db, `SELECT * FROM items WHERE id = ?`, id)
  if (!item) return []
  const photo = await one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM item_photos WHERE item_id = ?`, id)
  const missing = reviewFields({ ...item, has_photo: (photo?.n ?? 0) > 0 })
  await run(
    db, `UPDATE items SET needs_review = ?, review_fields = ? WHERE id = ?`,
    missing.length > 0 ? 1 : 0, missing.length > 0 ? missing.join(',') : null, id,
  )
  return missing
}

export async function loadItem(db: D1Database, store: string, id: number): Promise<ItemRow> {
  const item = await one<ItemRow>(db, `SELECT * FROM items WHERE id = ? AND store_id = ? AND deleted_at IS NULL`, id, store)
  if (!item) throw notFound('Ese artículo no está en el inventario de esta sucursal.')
  return item
}

/**
 * `ready` es derivado: costura terminada y saldo en cero. Se recalcula después
 * de cada pago, cancelación y fin de costura; nunca se pone a mano.
 */
export async function refreshReadiness(db: D1Database, itemId: number): Promise<ItemStatus> {
  const item = await one<ItemRow>(db, `SELECT * FROM items WHERE id = ?`, itemId)
  if (!item) return 'available'
  let balance = 0
  if (item.contract_id) {
    const contract = await one<{ total_cents: number }>(db, `SELECT total_cents FROM contracts WHERE id = ?`, item.contract_id)
    const payments = await all<{ id: number; paid_at: string; amount_cents: number; installment_id: number | null; voided_at: string | null }>(
      db,
      `SELECT id, paid_at, amount_cents, installment_id, voided_at FROM payments WHERE contract_id = ?`,
      item.contract_id,
    )
    balance = balanceOf(contract?.total_cents ?? 0, payments)
  }
  const next = deriveStatus(item, balance)
  if (next !== item.status) {
    await run(db, `UPDATE items SET status = ?, updated_at = ? WHERE id = ?`, next, nowIso(), itemId)
  }
  return next
}

// ─────────────────────────────────────────────────────────── consultas ──
app.get('/', async (c) => {
  const s = c.get('session')
  const q = (c.req.query('q') ?? '').trim()
  const status = c.req.query('status') ?? ''
  const kind = c.req.query('kind') ?? ''
  const acquisition = c.req.query('acquisition') ?? ''
  const condition = c.req.query('condition') ?? ''
  const review = c.req.query('review') === '1'
  const unavailable = c.req.query('unavailable') === '1'
  const sort = c.req.query('sort') ?? 'code'

  // Los filtros que no son «status» son compartidos: la lista los aplica todos,
  // y los chips de conteo los aplican también, sin el status de cada chip —
  // si no, «Accesorios» seguía contando vestidos reservados en su chip
  // «Reservado», porque el conteo ignoraba por completo el filtro de tipo.
  const shared: string[] = ['store_id = ?', 'deleted_at IS NULL']
  const sharedArgs: (string | number)[] = [s.store]
  if (q) {
    // Búsqueda ancha: código, nombre, marca, corte.
    shared.push('(code LIKE ?1x OR name LIKE ?1x OR IFNULL(brand,\'\') LIKE ?1x OR IFNULL(cut,\'\') LIKE ?1x)'.replace(/\?1x/g, '?'))
    const like = `%${q}%`
    sharedArgs.push(like, like, like, like)
  }
  // «accessories» = todo lo que no es vestido: mantillas, tiaras, cintos y
  // otros. Un tipo que no existe se rechaza en lugar de regresar una lista
  // vacía —así fue como «Agregar accesorio» se quedó vacío sin que nadie lo
  // notara cuando `accessory` dejó de ser un tipo.
  if (kind === 'accessories') shared.push("kind <> 'dress'")
  else if (kind) {
    if (!KINDS.includes(kind as ItemKind)) throw badRequest(`«${kind}» no es un tipo válido.`)
    shared.push('kind = ?'); sharedArgs.push(kind)
  }
  if (acquisition) { shared.push('acquisition = ?'); sharedArgs.push(acquisition) }
  if (condition) { shared.push('condition = ?'); sharedArgs.push(condition) }
  if (s.role !== 'owner') shared.push("status <> 'sold'")

  const where = [...shared]
  const args = [...sharedArgs]
  if (status) { where.push('status = ?'); args.push(status) }
  // «Disponible» es lo que de verdad se puede vender: un artículo en cero tiene
  // `status = 'available'` pero se cuenta en «No disponible», no aquí.
  if (status === 'available') where.push(`NOT (${UNAVAILABLE})`)
  if (review) where.push('needs_review = 1')
  if (unavailable) where.push(UNAVAILABLE)

  const columns: Record<string, string> = {
    code: 'code', name: 'name', kind: 'kind', brand: 'brand', price: 'price_cents',
    status: 'status', size: 'size', intake: 'intake_date', modified: 'modified_at', quantity: 'quantity',
    // La columna «Fotos» se ordena por cuántas trae; antes caía en código.
    photo: '(SELECT COUNT(*) FROM item_photos p WHERE p.item_id = items.id)',
  }
  const orderBy = columns[sort] ?? 'code'
  const dir = c.req.query('dir') === 'desc' ? 'DESC' : 'ASC'

  // Se ordena por lo que se eligió y nada más: lo vacío (sin cantidad, sin marca…)
  // va al final en cualquiera de los dos sentidos, y el código desempata. Antes
  // los «por verificar» subían siempre al principio y el orden elegido no se
  // notaba; ya tienen su propio filtro.
  const rows = await all<ItemRow & { photo_ids: string | null }>(
    c.env.DB,
    `SELECT items.*,
            (SELECT GROUP_CONCAT(file_id) FROM (
               SELECT file_id FROM item_photos WHERE item_id = items.id ORDER BY is_primary DESC, sort
             )) AS photo_ids
       FROM items WHERE ${where.join(' AND ')}
      ORDER BY (${orderBy} IS NULL OR ${orderBy} = '') ASC,
               ${orderBy} ${dir},
               code ASC
      LIMIT 500`,
    ...args,
  )
  const review_count = await one<{ n: number }>(
    c.env.DB,
    `SELECT COUNT(*) AS n FROM items WHERE ${shared.join(' AND ')} AND needs_review = 1`,
    ...sharedArgs,
  )
  const unavailable_count = await one<{ n: number }>(
    c.env.DB,
    `SELECT COUNT(*) AS n FROM items WHERE ${shared.join(' AND ')} AND ${UNAVAILABLE}`,
    ...sharedArgs,
  )
  const counts = await all<{ status: string; n: number }>(
    c.env.DB,
    `SELECT status, COUNT(*) AS n FROM items
      WHERE ${shared.join(' AND ')} AND NOT (status = 'available' AND ${UNAVAILABLE})
      GROUP BY status`,
    ...sharedArgs,
  )
  const total = await one<{ n: number }>(
    c.env.DB, `SELECT COUNT(*) AS n FROM items WHERE ${shared.join(' AND ')}`, ...sharedArgs,
  )
  return c.json({
    items: rows.map(({ photo_ids, ...r }) => ({ ...forRole(r, s.role), photos: photo_ids ? photo_ids.split(',') : [], available: isAvailable(r) })),
    counts,
    review_count: review_count?.n ?? 0,
    unavailable_count: unavailable_count?.n ?? 0,
    total: total?.n ?? 0,
  })
})

/** El inventario completo, crudo, para abrir en cualquier hoja de cálculo. */
app.get('/export', async (c) => {
  const s = c.get('session')
  const rows = await all<ItemRow>(
    c.env.DB,
    `SELECT * FROM items WHERE store_id = ? AND deleted_at IS NULL ${s.role !== 'owner' ? "AND status <> 'sold'" : ''} ORDER BY code`,
    s.store,
  )
  const columns = [
    'code', 'name', 'kind', 'acquisition', 'condition', 'brand', 'size', 'cut', 'color',
    ...(s.role === 'owner' ? ['cost_cents'] : []),
    'price_cents', 'quantity', 'status', 'location', 'notes', 'intake_date', 'modified_at', 'needs_review', 'review_fields',
  ]
  return csvResponse('inventario.csv', toCsv(columns, rows))
})

/** Catálogo del kiosko: lo que ve la novia, con los apartados de otras tabletas. */
app.get('/kiosk', async (c) => {
  const s = c.get('session')
  const sessionId = Number(c.req.query('session') ?? 0)
  // La principal primero: es la que se ve en la tarjeta y con la que abre el
  // detalle. `is_primary DESC` antes que `sort` porque `sort` no garantiza
  // que la principal quede al frente (se ordena por cómo se arrastraron,
  // no por cuál se marcó). Un accesorio sin existencias se sigue mostrando
  // —la novia tiene que poder verlo marcado «No disponible», no que
  // desaparezca— así que esto ya no filtra por cantidad, sólo por `status`.
  const rows = await all<ItemRow & { photo_ids: string | null }>(
    c.env.DB,
    `SELECT i.*,
            (SELECT GROUP_CONCAT(file_id) FROM (
               SELECT file_id FROM item_photos WHERE item_id = i.id ORDER BY is_primary DESC, sort
             )) AS photo_ids
       FROM items i
      WHERE i.store_id = ? AND i.deleted_at IS NULL AND i.status IN ('available','watching')
      ORDER BY i.kind, i.code`,
    s.store,
  )
  const store = await one<{ kiosk_show_prices: number }>(c.env.DB, `SELECT kiosk_show_prices FROM stores WHERE id = ?`, s.store)
  const favorites = sessionId
    ? await all<{ item_id: number }>(c.env.DB, `SELECT item_id FROM session_favorites WHERE session_id = ?`, sessionId)
    : []
  const favoriteIds = new Set(favorites.map((f) => f.item_id))

  return c.json({
    show_prices: !!store?.kiosk_show_prices,
    items: rows.map(({ photo_ids, ...r }) => ({
      ...forRole(r, s.role),
      photos: photo_ids ? photo_ids.split(',') : [],
      available: isAvailable(r),
      // Los modelos por pedido nunca se apagan: dos novias pueden encargarlo.
      held_by_other: r.acquisition === 'unidad' && r.held_by_session !== null && r.held_by_session !== sessionId,
      held_by_me: r.held_by_session === sessionId,
      favorite: favoriteIds.has(r.id),
    })),
  })
})

app.get('/:id{[0-9]+}', async (c) => {
  const s = c.get('session')
  const item = await loadItem(c.env.DB, s.store, Number(c.req.param('id')))
  const photos = await all<{ id: string; sort: number; is_primary: number }>(
    c.env.DB,
    `SELECT f.id, p.sort, p.is_primary FROM item_photos p
     JOIN files f ON f.id = p.file_id WHERE p.item_id = ? ORDER BY p.sort`,
    item.id,
  )
  return c.json({ item: { ...forRole(item, s.role), available: isAvailable(item) }, photos })
})

// ─────────────────────────────────────────────────────────────── alta ──
interface ItemInput {
  code?: string; name?: string; kind?: string; acquisition?: string; condition?: string
  brand?: string; size?: string; cut?: string; color?: string
  cost_cents?: number; price_cents?: number; quantity?: number | string | null
  location?: string; notes?: string; intake_date?: string
}

const ACQ = ['unidad', 'pedido']
const CONDITIONS = ['nuevo', 'muestra', 'exhibicion', 'liquidacion']

interface ValidatedItem {
  code: string; name: string; kind: ItemKind; acquisition: string; condition: string
  /** NULL = todavía no se cuenta. */
  quantity: number | null
}

/**
 * Resuelve la cantidad. Cualquier artículo puede llevar un número o ninguno
 * (vacío = no se cuenta, que es como entra lo importado del sitio). La única
 * excepción es un accesorio de los que se dieron de alta a mano: la base exige
 * que lleve número, y si no mandan ninguno al crearlo, 1 — un renglón nuevo
 * trae una pieza real en la mano, no cero.
 */
function resolveQuantity(kind: ItemKind, acquisition: string, raw: number | string | null | undefined, at: string): number | null {
  const blank = raw === undefined || raw === null || raw === ''
  if (blank) {
    if (kind !== 'dress' && acquisition === 'unidad') {
      if (raw === undefined) return 1
      throw badRequest(`Pon la cantidad${at}: este artículo no puede quedar sin contar.`)
    }
    return null
  }
  const n = Math.trunc(Number(raw))
  if (!Number.isFinite(n) || n < 0) throw badRequest(`La cantidad no puede ser negativa${at}.`)
  return n
}

function validateItem(input: ItemInput, line?: number): ValidatedItem {
  const at = line ? ` (renglón ${line})` : ''
  const code = String(input.code ?? '').trim()
  const name = String(input.name ?? '').trim()
  if (!code) throw badRequest(`Falta el código del artículo${at}.`)
  if (!name) throw badRequest(`Falta el nombre del artículo${at}.`)
  const kind = String(input.kind ?? 'dress') as ItemKind
  const acquisition = String(input.acquisition ?? 'unidad')
  const condition = String(input.condition ?? 'nuevo')
  if (!KINDS.includes(kind)) throw badRequest(`«${kind}» no es un tipo válido${at}. Usa dress, mantilla, tiara, cinto u otros.`)
  if (!ACQ.includes(acquisition)) throw badRequest(`«${acquisition}» no es una adquisición válida${at}. Usa unidad o pedido.`)
  if (!CONDITIONS.includes(condition)) throw badRequest(`«${condition}» no es una condición válida${at}.`)
  if ((input.price_cents ?? 0) < 0) throw badRequest(`El precio no puede ser negativo${at}.`)
  const quantity = resolveQuantity(kind, acquisition, input.quantity, at)
  return { code, name, kind, acquisition, condition, quantity }
}

app.post('/', async (c) => {
  const s = c.get('session')
  const body = await readJson<ItemInput>(c)
  const base = validateItem(body)
  const existing = await one<{ id: number }>(c.env.DB, `SELECT id FROM items WHERE store_id = ? AND code = ?`, s.store, base.code)
  if (existing) throw conflict(`Ya hay un artículo con el código «${base.code}». Usa otro.`)

  const result = await run(
    c.env.DB,
    `INSERT INTO items (store_id, code, kind, acquisition, condition, name, brand, size, cut, color,
                        cost_cents, price_cents, quantity, location, notes, intake_date)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    s.store, base.code, base.kind, base.acquisition, base.condition, base.name,
    body.brand ?? null, body.size ?? null, body.cut ?? null, body.color ?? null,
    s.role === 'owner' ? Math.trunc(body.cost_cents ?? 0) : 0,
    Math.trunc(body.price_cents ?? 0), base.quantity,
    body.location ?? null, body.notes ?? null, body.intake_date ?? todayISO(),
  )
  const id = Number(result.meta.last_row_id)
  await markReview(c.env.DB, id)
  await auditStmt(c.env.DB, { session: s, entity: 'item', entityId: id, action: 'create', after: { ...base } }).run()
  return c.json({ id }, 201)
})

/**
 * Las fotos del artículo. Se manda la lista completa y reemplaza a la
 * anterior: hasta cinco, una marcada como principal. Los archivos ya están
 * subidos por `/api/files` (el redimensionado ocurre en la tableta), aquí sólo
 * se amarran al artículo.
 */
app.put('/:id{[0-9]+}/photos', async (c) => {
  const s = c.get('session')
  const item = await loadItem(c.env.DB, s.store, Number(c.req.param('id')))
  const body = await readJson<{ photos?: { file_id?: string; is_primary?: boolean }[] }>(c)
  const photos = Array.isArray(body.photos) ? body.photos : []
  // La vendedora sólo puede ponerle fotos a un artículo recién dado de alta (que
  // todavía no tiene ninguna); cambiarlas después es de la dueña.
  if (s.role !== 'owner') {
    const has = await one<{ n: number }>(c.env.DB, `SELECT COUNT(*) AS n FROM item_photos WHERE item_id = ?`, item.id)
    if ((has?.n ?? 0) > 0) throw forbidden('Una vez guardado el artículo, sólo la dueña puede cambiar sus fotos.')
  }

  const ids: string[] = []
  for (const photo of photos) {
    const fileId = String(photo.file_id ?? '')
    // Sólo archivos de esta sucursal: nunca se amarra una foto de la otra.
    const file = await one<{ id: string }>(c.env.DB, `SELECT id FROM files WHERE id = ? AND store_id = ?`, fileId, s.store)
    if (!file) throw notFound('No se encontró una de las fotos.')
    if (!ids.includes(file.id)) ids.push(file.id)
  }
  // Si nadie la marcó, la primera es la principal: siempre hay una portada.
  const markedIndex = photos.findIndex((p) => p.is_primary)
  const primary = ids.length === 0 ? null : (ids[markedIndex === -1 ? 0 : Math.min(markedIndex, ids.length - 1)] as string)

  const before = (await all<{ file_id: string }>(c.env.DB, `SELECT file_id FROM item_photos WHERE item_id = ?`, item.id)).map((r) => r.file_id)
  const writes = [stmt(c.env.DB, `DELETE FROM item_photos WHERE item_id = ?`, item.id)]
  ids.forEach((fileId, i) => {
    writes.push(stmt(
      c.env.DB,
      `INSERT INTO item_photos (item_id, file_id, sort, is_primary) VALUES (?,?,?,?)`,
      item.id, fileId, i, fileId === primary ? 1 : 0,
    ))
  })
  writes.push(auditStmt(c.env.DB, { session: s, entity: 'item', entityId: item.id, action: 'photos', after: { photos: ids.length } }))
  await c.env.DB.batch(writes)
  await markReview(c.env.DB, item.id)
  // Las fotos que se quitaron o reemplazaron se borran, si ya no son de nada
  // más; antes se quedaban guardadas para siempre, sueltas.
  await deleteIfUnlinked(c.env.DB, c.env.R2, before.filter((id) => !ids.includes(id)))

  return c.json({ photos: ids.length })
})

app.patch('/:id{[0-9]+}', async (c) => {
  const s = c.get('session')
  const item = await loadItem(c.env.DB, s.store, Number(c.req.param('id')))
  const body = await readJson<ItemInput>(c)
  // La dueña edita todo. La vendedora, una vez guardado el artículo, sólo
  // ajusta la cantidad: cualquier otro campo se rechaza entero, no se ignora.
  if (s.role !== 'owner') {
    const others = Object.keys(body).filter((key) => key !== 'quantity')
    if (others.length > 0 || body.quantity === undefined) {
      throw forbidden('Una vez guardado el artículo, sólo la dueña puede editarlo. Tú puedes ajustar la cantidad.')
    }
  }
  const validated = validateItem({
    code: body.code ?? item.code,
    name: body.name ?? item.name,
    kind: body.kind ?? item.kind,
    acquisition: body.acquisition ?? item.acquisition,
    condition: body.condition ?? item.condition,
    price_cents: body.price_cents ?? item.price_cents,
    // Si no mandan cantidad, la que ya tenía sigue valiendo. Mandar null
    // —o vacío— es a propósito: dejar de contarla.
    quantity: body.quantity !== undefined ? body.quantity : (item.quantity ?? undefined),
  })

  // The code is editable: an item imported without one carries a placeholder,
  // and she has to be able to replace it with what is written on the tag.
  if (body.code !== undefined && String(body.code).trim() !== item.code) {
    const taken = await one<{ id: number }>(
      c.env.DB, `SELECT id FROM items WHERE store_id = ? AND code = ? AND id <> ?`,
      s.store, String(body.code).trim(), item.id,
    )
    if (taken) throw conflict(`Ya hay un artículo con el código «${String(body.code).trim()}». Usa otro.`)
  }

  const fields = ['code', 'name', 'brand', 'size', 'cut', 'color', 'location', 'notes', 'condition', 'kind', 'acquisition', 'intake_date'] as const
  const sets: string[] = []
  const args: (string | number | null)[] = []
  for (const f of fields) {
    if (body[f] !== undefined) { sets.push(`${f} = ?`); args.push(f === 'code' ? String(body[f]).trim() : (body[f] as string)) }
  }
  for (const f of ['cost_cents', 'price_cents'] as const) {
    if (body[f] !== undefined) { sets.push(`${f} = ?`); args.push(Math.trunc(body[f] as number)) }
  }
  // La cantidad se vuelve a escribir en cuanto cambia cualquier cosa que la
  // afecte — ella misma, o `kind`/`acquisition`, que deciden si de plano
  // aplica — no sólo cuando la manda el formulario.
  if (body.quantity !== undefined || body.kind !== undefined || body.acquisition !== undefined) {
    sets.push('quantity = ?'); args.push(validated.quantity)
  }
  if (sets.length === 0) return c.json({ ok: true })
  sets.push('updated_at = ?'); args.push(nowIso())
  args.push(item.id, s.store)

  await c.env.DB.batch([
    stmt(c.env.DB, `UPDATE items SET ${sets.join(', ')} WHERE id = ? AND store_id = ?`, ...args),
    auditStmt(c.env.DB, { session: s, entity: 'item', entityId: item.id, action: 'update', before: item, after: body }),
  ])
  // Recomputed from what is now stored, so filling in the last missing field
  // clears the flag on its own and nobody has to remember to.
  await markReview(c.env.DB, item.id)
  return c.json({ ok: true })
})

/**
 * Quitar un artículo del inventario. No se borra: deja de verse y de contar
 * (`deleted_at`), con quién y cuándo. Su código se libera (se le agrega
 * «[quitado …]») para poder volver a darlo de alta; el original queda en la
 * bitácora. Un vestido en un contrato que sigue en curso no se puede quitar.
 */
app.delete('/:id{[0-9]+}', requireOwner, async (c) => {
  const s = c.get('session')
  const item = await loadItem(c.env.DB, s.store, Number(c.req.param('id')))
  if (item.contract_id && !['sold', 'retired'].includes(item.status)) {
    throw conflict('Ese vestido está en un contrato en curso.')
  }
  const now = nowIso()
  await c.env.DB.batch([
    stmt(c.env.DB, `UPDATE items SET deleted_at = ?, deleted_by = ?, code = ?, held_by_session = NULL WHERE id = ? AND store_id = ?`,
      now, s.userId, `${item.code} [quitado ${item.id}]`, item.id, s.store),
    auditStmt(c.env.DB, { session: s, entity: 'item', entityId: item.id, action: 'delete', before: item }),
  ])
  return c.json({ ok: true })
})

// ──────────────────────────────────────────── transiciones con nombre ──
const ACTIONS: ItemAction[] = ['hold', 'release', 'reserve', 'tailoring/start', 'tailoring/done', 'deliver', 'retire', 'unretire']

for (const action of ACTIONS) {
  app.post(`/:id{[0-9]+}/${action}`, async (c) => {
    const s = c.get('session')
    const item = await loadItem(c.env.DB, s.store, Number(c.req.param('id')))
    const verdict = canTransition(item, action)
    if (!verdict.ok) throw conflict(verdict.message)

    const now = nowIso()
    const sets: string[] = ['status = ?', 'updated_at = ?']
    const args: (string | number | null)[] = [verdict.to, now]

    if (action === 'hold') {
      const body = await readJson<{ session_id?: number }>(c)
      sets.push('held_by_session = ?'); args.push(Number(body.session_id ?? 0) || null)
    }
    if (action === 'release') { sets.push('held_by_session = ?'); args.push(null) }
    if (action === 'tailoring/start') { sets.push('tailoring_started_at = ?'); args.push(now) }
    if (action === 'tailoring/done') { sets.push('tailoring_done_at = ?'); args.push(now) }
    if (action === 'deliver') { sets.push('delivered_at = ?'); args.push(now) }

    args.push(item.id, s.store)
    await c.env.DB.batch([
      stmt(c.env.DB, `UPDATE items SET ${sets.join(', ')} WHERE id = ? AND store_id = ?`, ...args),
      auditStmt(c.env.DB, { session: s, entity: 'item', entityId: item.id, action, before: { status: item.status }, after: { status: verdict.to } }),
    ])
    if (action === 'tailoring/done') await refreshReadiness(c.env.DB, item.id)
    if (action === 'deliver' && item.contract_id) {
      await c.env.DB.batch([
        stmt(c.env.DB, `UPDATE contracts SET status = 'delivered', updated_at = ? WHERE id = ?`, now, item.contract_id),
        auditStmt(c.env.DB, { session: s, entity: 'contract', entityId: item.contract_id, action: 'delivered' }),
      ])
    }
    return c.json({ status: verdict.to })
  })
}

/** Aviso a la novia de que el vestido está listo. De aquí corre el hotel de vestido. */
app.post('/:id{[0-9]+}/notify-ready', async (c) => {
  const s = c.get('session')
  const item = await loadItem(c.env.DB, s.store, Number(c.req.param('id')))
  const status = await refreshReadiness(c.env.DB, item.id)
  if (status !== 'ready') {
    throw conflict('Todavía no está listo: falta terminar la costura o liquidar el saldo.')
  }
  const now = nowIso()
  await c.env.DB.batch([
    stmt(c.env.DB, `UPDATE items SET ready_notified_at = ?, updated_at = ? WHERE id = ? AND store_id = ?`, now, now, item.id, s.store),
    auditStmt(c.env.DB, { session: s, entity: 'item', entityId: item.id, action: 'notify-ready', after: { ready_notified_at: now } }),
  ])
  return c.json({ ready_notified_at: now })
})

// ─────────────────────────────────────────────────────── importar CSV ──
/** Valida todos los renglones; si uno falla no se inserta ninguno. */
app.post('/import', requireOwner, async (c) => {
  const s = c.get('session')
  const text = await c.req.text()
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '')
  if (lines.length < 2) throw badRequest('El archivo no trae renglones.')

  const header = splitCsvLine(lines[0] as string).map((h) => h.trim().toLowerCase())
  const required = ['code', 'name', 'price']
  for (const col of required) {
    if (!header.includes(col)) throw badRequest(`Falta la columna «${col}» en el encabezado.`)
  }
  const index = (name: string) => header.indexOf(name)

  const parsed: ItemInput[] = []
  for (let i = 1; i < lines.length; i++) {
    const cells = splitCsvLine(lines[i] as string)
    const cell = (name: string) => (index(name) >= 0 ? (cells[index(name)] ?? '').trim() : '')
    // A missing price is no longer a rejection: the row comes in and is flagged
    // for review. Dropping it would lose a dress the shop actually owns.
    const priceRaw = cell('price').replace(/[^0-9.]/g, '')
    const photoUrl = cell('photo_url')
    const item: ItemInput = {
      code: cell('code'), name: cell('name'), brand: cell('brand') || undefined,
      cut: cell('cut') || undefined, size: cell('size') || undefined,
      kind: cell('kind') || 'dress', acquisition: cell('acquisition') || 'unidad',
      condition: cell('condition') || 'nuevo',
      price_cents: priceRaw === '' ? 0 : Math.round(Number(priceRaw) * 100),
      quantity: cell('quantity') || undefined,
      // La descarga de photo_url queda para el siguiente paso; el enlace se
      // guarda en las notas para no perderlo.
      notes: photoUrl ? `foto: ${photoUrl}` : undefined,
    }
    // Normaliza `quantity` al valor resuelto (1 por omisión si la fila lo
    // necesita) antes de guardarla: lo que se inserta es lo que ya se validó.
    item.quantity = validateItem(item, i + 1).quantity ?? undefined
    parsed.push(item)
  }

  const codes = parsed.map((p) => p.code as string)
  const dupes = codes.filter((code, i) => codes.indexOf(code) !== i)
  if (dupes.length) throw badRequest(`El archivo repite el código «${dupes[0]}».`)
  const placeholders = codes.map(() => '?').join(',')
  const clashes = await all<{ code: string }>(
    c.env.DB, `SELECT code FROM items WHERE store_id = ? AND code IN (${placeholders})`, s.store, ...codes,
  )
  if (clashes.length) throw conflict(`El código «${clashes[0]?.code}» ya existe en el inventario. No se importó nada.`)

  await c.env.DB.batch([
    ...parsed.map((p) =>
      stmt(
        c.env.DB,
        `INSERT INTO items (store_id, code, kind, acquisition, condition, name, brand, size, cut, price_cents, quantity, notes, intake_date)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        s.store, p.code as string, p.kind as string, p.acquisition as string, p.condition as string,
        p.name as string, p.brand ?? null, p.size ?? null, p.cut ?? null,
        p.price_cents ?? 0, p.quantity ?? null, p.notes ?? null, todayISO(),
      ),
    ),
    auditStmt(c.env.DB, { session: s, entity: 'item', entityId: null, action: 'import', after: { rows: parsed.length } }),
  ])
  // Flag whatever came in incomplete. One pass per row, but an import is a
  // deliberate one-off the owner runs, not a hot path.
  const inserted = await all<{ id: number }>(
    c.env.DB, `SELECT id FROM items WHERE store_id = ? AND code IN (${placeholders})`, s.store, ...codes,
  )
  let flagged = 0
  for (const row of inserted) {
    if ((await markReview(c.env.DB, row.id)).length > 0) flagged++
  }
  return c.json({ imported: parsed.length, needs_review: flagged })
})

function splitCsvLine(line: string): string[] {
  const out: string[] = []
  let current = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { current += '"'; i++ }
      else if (ch === '"') quoted = false
      else current += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') { out.push(current); current = '' }
    else current += ch
  }
  out.push(current)
  return out
}

export default app
