/**
 * El estado de un artículo sólo dice si se ofrece o no. Venderlo no lo cambia:
 * cualquier artículo se puede volver a vender, y la costura, el aviso y la
 * entrega son de cada contrato (ver `nextProgress`).
 */
export type ItemStatus = 'available' | 'watching' | 'retired'
export type ItemAction = 'hold' | 'release' | 'retire' | 'unretire'

export interface ItemLike {
  status: ItemStatus
  acquisition: 'unidad' | 'pedido'
}

export const TRANSITIONS: Record<ItemAction, { from: ItemStatus[]; to: ItemStatus }> = {
  hold: { from: ['available'], to: 'watching' },
  release: { from: ['watching'], to: 'available' },
  retire: { from: ['available'], to: 'retired' },
  unretire: { from: ['retired'], to: 'available' },
}

export type TransitionResult =
  | { ok: true; to: ItemStatus }
  | { ok: false; message: string }

/** Los modelos por pedido nunca se apartan: dos novias pueden encargar el mismo. */
export function canTransition(item: ItemLike, action: ItemAction): TransitionResult {
  if (item.acquisition === 'pedido') {
    return { ok: false, message: 'Los modelos por pedido no se apartan ni cambian de estado.' }
  }
  const rule = TRANSITIONS[action]
  if (!rule.from.includes(item.status)) {
    return {
      ok: false,
      message: `No se puede pasar de «${STATUS_ES[item.status]}» a «${STATUS_ES[rule.to]}».`,
    }
  }
  return { ok: true, to: rule.to }
}

export const STATUS_ES: Record<ItemStatus, string> = {
  available: 'Disponible',
  watching: 'Viendo ahora',
  retired: 'Retirado',
}

// ───────────────────────────────── el avance del vestido, por contrato ──
export interface Progress {
  tailoring_started_at: string | null
  tailoring_done_at: string | null
  ready_notified_at: string | null
  delivered_at: string | null
}

export const PROGRESS_STEPS = [
  { action: 'tailoring/start', column: 'tailoring_started_at', label: 'Entró a costura' },
  { action: 'tailoring/done', column: 'tailoring_done_at', label: 'Terminó la costura' },
  { action: 'notify-ready', column: 'ready_notified_at', label: 'Se le avisó a la clienta' },
  { action: 'deliver', column: 'delivered_at', label: 'Se entregó' },
] as const satisfies readonly { action: string; column: keyof Progress; label: string }[]

export type ProgressAction = (typeof PROGRESS_STEPS)[number]['action']

/** Por qué no se puede dar este paso todavía, o null si sí se puede. */
export function progressProblem(p: Progress, action: ProgressAction, balanceCents: number): string | null {
  const step = PROGRESS_STEPS.find((s) => s.action === action)
  if (step && p[step.column]) return `Ya está registrado: «${step.label}».`
  if (action === 'tailoring/done' && !p.tailoring_started_at) return 'Primero registra que entró a costura.'
  if (action === 'notify-ready' || action === 'deliver') {
    if (!p.tailoring_done_at) return 'Todavía no está listo: falta terminar la costura.'
    if (balanceCents > 0) return 'Todavía no está listo: falta liquidar el saldo.'
  }
  return null
}

/**
 * Hotel de vestido: se acumula por día una vez pasada la ventana libre desde
 * que se le avisó a la novia que estaba listo.
 */
export function hotelCharge(
  readyNotifiedAt: string | null,
  today: string,
  freeDays: number,
  dailyCents: number,
): { days_charged: number; amount_cents: number } {
  if (!readyNotifiedAt) return { days_charged: 0, amount_cents: 0 }
  const notified = readyNotifiedAt.slice(0, 10)
  const elapsed = Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${notified}T00:00:00Z`)) / 86_400_000)
  const days_charged = Math.max(0, elapsed - freeDays)
  return { days_charged, amount_cents: days_charged * dailyCents }
}

/**
 * Prefix the catalog importer puts on a code it had to invent because the site
 * carried neither an SKU nor a usable model name. It is deliberately visible in
 * the code column, and it is what keeps the `code` flag alive across recomputes:
 * the moment she types her own code the prefix is gone and the flag clears.
 */
export const NO_CODE_PREFIX = 's/n-'

/**
 * Which fields an item is still missing. The single source of truth for the
 * `needs_review` flag: the importer calls it, and so does every write that can
 * fill one of these in, so filling the last gap clears the flag by itself.
 *
 * Mandatory: price, code, model name, quantity, a photo — and the brand, but
 * only on a dress. Cost, size, cut, colour and notes are never gaps. An item
 * with no stock left (quantity 0, or below it after selling more than there
 * were) is never flagged at all: «No disponible» is the only thing that matters
 * about it. A blank quantity (null) IS a gap: nobody has counted it yet. None
 * of this blocks a sale; it is only a reminder.
 */
export function reviewFields(item: {
  code?: string | null
  name?: string | null
  brand?: string | null
  kind?: string | null
  price_cents?: number | null
  quantity?: number | null
  has_photo?: boolean
}): string[] {
  if (typeof item.quantity === 'number' && item.quantity <= 0) return []
  const missing: string[] = []
  // Price first: without it the contract would come out at zero.
  if (!item.price_cents || item.price_cents <= 0) missing.push('price')
  const code = String(item.code ?? '').trim()
  if (!code || code.startsWith(NO_CODE_PREFIX)) missing.push('code')
  if (!String(item.name ?? '').trim()) missing.push('name')
  if (item.kind === 'dress' && !String(item.brand ?? '').trim()) missing.push('brand')
  if (item.quantity === null || item.quantity === undefined) missing.push('quantity')
  // A photo is never optional: the kiosk has nothing to show the bride without one.
  if (!item.has_photo) missing.push('photo')
  return missing
}
