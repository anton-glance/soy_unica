import { buildXlsx, type Cell, type Sheet } from './xlsx'
import { STORE_FOLDER, contractFolder, filePath, itemFolder, type ExportFile, type StoreId } from '../../shared/exportPaths'

/**
 * De las tablas de la base a los archivos del respaldo: un Excel por módulo y
 * por sucursal, el índice de fotos, los ajustes, la bitácora, las tablas
 * originales en CSV y un LEEME que explica todo. Lo usan «Descargar todo» y el
 * respaldo semanal en Google Drive: las dos copias salen idénticas.
 *
 *   SoyUnica-respaldo-AAAA-MM-DD/
 *     LEEME.txt
 *     Ajustes.xlsx · Bitácora.xlsx
 *     Datos originales/<tabla>.csv
 *     MTY/  CDMX/
 *       Inventario.xlsx · Clientes.xlsx · Ventas.xlsx · Pagos.xlsx · Gastos.xlsx
 *       Índice de fotos.xlsx
 *       Fotos/Inventario/… · Fotos/Clientes/… · Fotos/Gastos/…
 */

export type Row = Record<string, unknown>
export type Tables = Record<string, Row[]>

export interface OutFile { path: string; bytes: Uint8Array }

const enc = new TextEncoder()
const STORES: StoreId[] = ['mty', 'cdmx']

// ─────────────────────────────────────────────────────────── utilidades ──
const s = (v: unknown): string => (v === null || v === undefined ? '' : String(v))
const n = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0) || 0)
const id = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))
const money = (v: unknown): Cell => ({ money: v === null || v === undefined ? null : n(v) })
const date = (v: unknown): Cell => ({ date: v ? s(v) : null })
const datetime = (v: unknown): Cell => ({ datetime: v ? s(v) : null })
const yesNo = (v: unknown): string => (n(v) === 1 ? 'Sí' : '')

const MX_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' })
/** El mes (AAAA-MM) de una fecha o de una marca de tiempo, en hora de México. */
function monthOf(v: unknown): string {
  const raw = s(v)
  if (!raw) return 'Sin fecha'
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw.slice(0, 7)
  const ms = Date.parse(raw.endsWith('Z') || raw.includes('+') ? raw : `${raw.replace(' ', 'T')}Z`)
  return Number.isFinite(ms) ? MX_DAY.format(new Date(ms)).slice(0, 7) : 'Sin fecha'
}

function groupBy<T>(rows: T[], key: (r: T) => unknown): Map<unknown, T[]> {
  const out = new Map<unknown, T[]>()
  for (const r of rows) {
    const k = key(r)
    const list = out.get(k)
    if (list) list.push(r)
    else out.set(k, [r])
  }
  return out
}

/** «Todo» y una hoja por mes, del más reciente al más antiguo. */
function withMonths(columns: string[], rows: { month: string; cells: Cell[] }[]): Sheet[] {
  const months = [...new Set(rows.map((r) => r.month))].sort().reverse()
  return [
    { name: 'Todo', columns, rows: rows.map((r) => r.cells) },
    ...months.map((m) => ({ name: m, columns, rows: rows.filter((r) => r.month === m).map((r) => r.cells) })),
  ]
}

const CONTRACT_STATUS: Record<string, string> = {
  draft: 'Borrador', active: 'Activo', paid: 'Liquidado', delivered: 'Entregado', cancelled: 'Cancelado',
  cancelled_forfeit: 'Cancelado (pierde anticipo)', transferred: 'Traspasado', void: 'Anulado',
}
const ITEM_STATUS: Record<string, string> = {
  available: 'Disponible', watching: 'Viendo ahora', reserved: 'Reservado', tailoring: 'En costura',
  tailored: 'Costura lista', ready: 'Listo para entrega', sold: 'Vendido', retired: 'Retirado',
}
const pct = (v: unknown): Cell => (v === null || v === undefined || v === '' ? null : Number(v))
const KIND: Record<string, string> = { dress: 'Vestido', mantilla: 'Mantilla', tiara: 'Tiara', cinto: 'Cinto', otros: 'Otro' }
const METHOD: Record<string, string> = { cash: 'Efectivo', transfer: 'Transferencia', points: 'Puntos' }
const LINE: Record<string, string> = {
  dress: 'Vestido', accessory: 'Accesorio', surcharge: 'Cargo', gift_credit: 'Crédito',
  shipping: 'Envío', alteration: 'Ajuste del vestido', other: 'Otro concepto',
}
const OUTCOME: Record<string, string> = { won: 'Se vendió', lost: 'No se vendió', abandoned: 'Abandonada' }
const POINTS_KIND: Record<string, string> = { manual: 'Manual', payment: 'Pago con puntos', payment_void: 'Pago cancelado (devueltos)' }
const FILE_KIND: Record<string, string> = {
  item_photo: 'Foto de artículo', receipt: 'Comprobante de pago', expense: 'Comprobante de gasto',
  measurement_sheet: 'Hoja de medidas', contract: 'Contrato firmado', adjustments: 'Ajustes de medidas', delivery: 'Entrega del vestido',
}

const BOM = String.fromCharCode(0xfeff)
/** CSV con BOM: Excel lo abre con acentos sin preguntar. */
function csv(rows: Row[]): Uint8Array {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((c) => c !== '_rowid')
  const cell = (v: unknown) => {
    const t = s(v)
    return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t
  }
  const lines = [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))]
  return enc.encode(`${BOM}${lines.join('\r\n')}\r\n`)
}

/** Las hojas de ajustes tal como están en la base, con sus nombres de columna. */
function rawSheet(name: string, rows: Row[]): Sheet {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((c) => c !== '_rowid')
  return { name, columns: cols, rows: rows.map((r) => cols.map((c) => (r[c] === null || r[c] === undefined ? null : typeof r[c] === 'number' ? (r[c] as number) : s(r[c])))) }
}

// ─────────────────────────────────────────────────────────────── armado ──
export interface BuildResult {
  files: OutFile[]
  /** Fotos con su ruta final, para bajarlas y meterlas al ZIP. */
  photos: (ExportFile & { path: string })[]
}

export async function buildExport(tables: Tables, fileRows: ExportFile[], generatedAt: Date, onStep?: (label: string) => void): Promise<BuildResult> {
  // Lo quitado por la dueña (`deleted_at`) no sale en los Excel ni cuenta en
  // sus totales; sí queda, marcado, en «Datos originales».
  const t = (name: string) => (tables[name] ?? []).filter((r) => !r.deleted_at)
  const users = new Map(t('users').map((u) => [id(u.id), s(u.name)]))
  const customers = new Map(t('customers').map((c) => [id(c.id), c]))
  const contracts = new Map(t('contracts').map((c) => [id(c.id), c]))
  const items = new Map(t('items').map((i) => [id(i.id), i]))
  const statuses = new Map(t('client_statuses').map((x) => [id(x.id), s(x.name)]))
  const customerName = (cid: unknown) => {
    const c = customers.get(id(cid))
    return c ? `${s(c.name)} ${s(c.apellido)}`.trim() : ''
  }

  const photos = fileRows.map((f) => ({ ...f, path: filePath(f) }))
  const pathById = new Map(photos.map((p) => [p.id, p.path]))
  const inStore = (path: string, store: StoreId) => path.slice(STORE_FOLDER[store].length + 1)

  const paymentsByContract = groupBy(t('payments'), (p) => id(p.contract_id))
  const linesByContract = groupBy(t('contract_items'), (l) => id(l.contract_id))
  const adjByContract = groupBy(t('contract_adjustments'), (a) => id(a.contract_id))
  const commentsByContract = groupBy(t('contract_comments'), (x) => id(x.contract_id))
  const pointsByCustomer = groupBy(t('customer_points'), (p) => id(p.customer_id))
  const contractsByCustomer = groupBy(t('contracts'), (c) => id(c.customer_id))
  const filesByPayment = groupBy(t('payment_files'), (pf) => id(pf.payment_id))
  const photosByItem = groupBy(t('item_photos'), (p) => id(p.item_id))
  const installmentsByContract = groupBy(t('installments'), (x) => id(x.contract_id))
  const sessionsByCustomer = groupBy(t('kiosk_sessions'), (x) => id(x.customer_id))
  const docsByContract = groupBy(photos.filter((p) => p.contract_id !== null && p.kind !== 'receipt'), (p) => p.contract_id)
  const livePaid = (cid: number | null) => (paymentsByContract.get(cid) ?? []).filter((p) => !p.voided_at).reduce((a, p) => a + n(p.amount_cents), 0)

  /** Nombre de la hoja de una clienta: «17 Ana Pérez» (≤ 31, sin caracteres que Excel no acepta). */
  const clientSheetName = (c: Row) => `${id(c.id)} ${customerName(c.id)}`.replace(/[[\]:*?/\\]/g, '-').slice(0, 31).trim()

  function clientSheet(c: Row, store: StoreId): Sheet {
    const cid = id(c.id)
    const rows: Cell[][] = []
    const section = (title: string, head: string[], body: Cell[][]) => {
      if (body.length === 0) return
      rows.push([], [{ bold: title }], head.map((h) => ({ bold: h })), ...body)
    }
    rows.push([{ text: '← Todas las clientas', sheet: 'Todo' }], [], [{ bold: 'Clienta' }])
    rows.push(['Clienta ID', cid], ['Nombre', s(c.name)], ['Apellido', s(c.apellido)], ['Teléfono', s(c.phone)],
      ['Fecha de boda', date(c.wedding_date)], ['Estado', statuses.get(id(c.status_id)) ?? ''], ['Alta', datetime(c.created_at)],
      ['Puntos', (pointsByCustomer.get(cid) ?? []).reduce((a, p) => a + n(p.points), 0)])
    if (s(c.source)) rows.push(['Origen', s(c.source)])
    if (s(c.notes)) rows.push(['Notas', s(c.notes)])

    for (const k of (contractsByCustomer.get(cid) ?? []).sort((a, b) => n(a.id) - n(b.id))) {
      const kid = id(k.id)
      const paid = livePaid(kid)
      const folder = contractFolder({ id: n(k.id), folio: s(k.folio), customer_name: customerName(cid) })
      rows.push([], [{ bold: `Contrato ${s(k.folio)}` }])
      rows.push(['Contrato ID', kid], ['Estado', CONTRACT_STATUS[s(k.status)] ?? s(k.status)], ['Firmado', datetime(k.signed_at)],
        ['Plan', s(k.plan_name)], ['Vendedora', users.get(id(k.seller_id)) ?? ''], ['Precio de lista', money(k.list_total_cents)],
        ['Descuento', money(k.discount_cents)],
        ['Ajustes de valor', money((adjByContract.get(kid) ?? []).reduce((a, x) => a + n(x.delta_cents), 0))],
        ['Total', money(k.total_cents)], ['Pagado', money(paid)], ['Saldo', money(n(k.total_cents) - paid)],
        ['Entró a costura', datetime(k.tailoring_started_at)], ['Terminó la costura', datetime(k.tailoring_done_at)],
        ['Se le avisó', datetime(k.ready_notified_at)], ['Se entregó', datetime(k.delivered_at)],
        ['Carpeta de documentos', { text: folder, href: folder }])
      section('Lo que se llevó', ['Tipo', 'Descripción', 'Precio', 'Agregado después', 'Detalle'],
        (linesByContract.get(kid) ?? []).map((l) => [LINE[s(l.line_kind)] ?? s(l.line_kind), s(l.description), money(l.price_cents), datetime(l.added_at), s(l.note)]))
      section('Plan de pagos', ['Número', 'Vence', 'Monto', '% pactado'],
        (installmentsByContract.get(kid) ?? []).sort((a, b) => n(a.seq) - n(b.seq))
          .map((x) => [n(x.seq), x.due_type === 'on_pickup' ? 'Al recoger' : date(x.due_date), money(x.amount_cents), pct(x.pct)]))
      section('Pagos', ['Fecha', 'Monto', 'Forma de pago', 'Nota', 'Cobró', 'Cancelado', 'Motivo de cancelación', 'Comprobante'],
        (paymentsByContract.get(kid) ?? []).map((p) => {
          const file = (filesByPayment.get(id(p.id)) ?? [])[0]
          const path = file ? inStore(pathById.get(s(file.file_id)) ?? '', store) : ''
          return [date(p.paid_at), money(p.amount_cents), METHOD[s(p.method)] ?? s(p.method), s(p.receipt_folio),
            users.get(id(p.collected_by)) ?? '', datetime(p.voided_at), s(p.void_reason), path ? { text: 'Ver foto', href: path } : null]
        }))
      section('Ajustes de valor', ['Fecha', 'Ajuste', 'Total antes', 'Total después', 'Motivo', 'Registró'],
        (adjByContract.get(kid) ?? []).map((x) => [datetime(x.created_at), money(x.delta_cents), money(x.total_before_cents),
          money(x.total_after_cents), s(x.reason), users.get(id(x.created_by)) ?? '']))
      section('Comentarios', ['Fecha', 'Escribió', 'Comentario'],
        (commentsByContract.get(kid) ?? []).map((x) => [datetime(x.created_at), users.get(id(x.created_by)) ?? '', s(x.body)]))
      section('Documentos', ['Documento', 'Fecha', 'Foto'],
        (docsByContract.get(kid) ?? []).map((d) => [d.label ?? FILE_KIND[d.kind] ?? d.kind, datetime(d.created_at), { text: 'Ver foto', href: inStore(d.path, store) }]))
    }

    section('Puntos', ['Fecha', 'Puntos', 'Tipo', 'Motivo', 'Registró'],
      (pointsByCustomer.get(cid) ?? []).map((p) => [datetime(p.created_at), n(p.points), POINTS_KIND[s(p.kind)] ?? s(p.kind), s(p.reason), users.get(id(p.created_by)) ?? '']))
    section('Citas', ['Abierta', 'Cerrada', 'Resultado', 'Motivo', 'Nota'],
      (sessionsByCustomer.get(cid) ?? []).map((x) => [datetime(x.opened_at), datetime(x.closed_at), OUTCOME[s(x.outcome)] ?? s(x.outcome), s(x.reason), s(x.note)]))

    return { name: clientSheetName(c), columns: ['', '', '', '', '', '', '', ''], rows, plain: true }
  }

  const files: OutFile[] = []
  const add = async (path: string, sheets: Sheet[]) => { files.push({ path, bytes: await buildXlsx(sheets) }) }

  for (const store of STORES) {
    const F = STORE_FOLDER[store]
    const mine = (r: Row) => s(r.store_id) === store
    onStep?.(`${F}: Inventario`)

    // Inventario: una sola lista (no tiene sentido por mes) y sus fotos.
    const storeItems = t('items').filter(mine).sort((a, b) => s(a.code).localeCompare(s(b.code)))
    await add(`${F}/Inventario.xlsx`, [
      {
        name: 'Inventario',
        columns: ['Artículo ID', 'Código', 'Tipo', 'Modelo', 'Marca', 'Talla', 'Corte', 'Color', 'Precio', 'Costo', 'Cantidad',
          'Estado', 'Adquisición', 'Condición', 'Notas', 'Fecha de ingreso', 'Contrato (folio)', 'Fotos',
          'Carpeta de fotos', 'Por verificar', 'Modificado', 'Alta'],
        rows: storeItems.map((i) => [
          id(i.id), s(i.code), KIND[s(i.kind)] ?? s(i.kind), s(i.name), s(i.brand), s(i.size), s(i.cut), s(i.color),
          money(i.price_cents), money(i.cost_cents), i.quantity === null || i.quantity === undefined ? null : n(i.quantity),
          ITEM_STATUS[s(i.status)] ?? s(i.status), s(i.acquisition), s(i.condition), s(i.notes),
          date(i.intake_date), s(contracts.get(id(i.contract_id))?.folio), (photosByItem.get(id(i.id)) ?? []).length,
          (photosByItem.get(id(i.id)) ?? []).length > 0 ? itemFolder({ id: n(i.id), code: s(i.code), name: s(i.name) }) : '',
          s(i.review_fields), datetime(i.modified_at), datetime(i.created_at),
        ]),
      },
      {
        name: 'Fotos',
        columns: ['Artículo ID', 'Código', 'Orden', 'Principal', 'Archivo ID', 'Ruta'],
        rows: t('item_photos').filter((p) => s(items.get(id(p.item_id))?.store_id) === store).map((p) => [
          id(p.item_id), s(items.get(id(p.item_id))?.code), n(p.sort) + 1, yesNo(p.is_primary), s(p.file_id),
          inStore(pathById.get(s(p.file_id)) ?? '', store),
        ]),
      },
    ])

    // Clientes: «Todo» con una fila por clienta y su enlace a una hoja propia
    // («ficha») con todo lo suyo: datos, cada contrato con lo que se llevó, su
    // plan, sus pagos, ajustes y comentarios, sus documentos con el enlace a
    // la foto, sus puntos y sus citas.
    onStep?.(`${F}: Clientes`)
    const storeCustomers = t('customers').filter(mine).sort((a, b) => n(a.id) - n(b.id))
    const sheetOf = (c: Row) => clientSheetName(c)
    const fichas: Sheet[] = storeCustomers.map((c) => clientSheet(c, store))
    await add(`${F}/Clientes.xlsx`, [
      {
        name: 'Todo',
        columns: ['Clienta ID', 'Nombre', 'Apellido', 'Teléfono', 'Fecha de boda', 'Estado', 'Contratos', 'Total', 'Pagado', 'Saldo',
          'Puntos', 'Alta', 'Ficha', 'Carpeta de documentos'],
        rows: storeCustomers.map((c) => {
          const own = contractsByCustomer.get(id(c.id)) ?? []
          const total = own.filter((k) => k.status !== 'void').reduce((a, k) => a + n(k.total_cents), 0)
          const paid = own.reduce((a, k) => a + livePaid(id(k.id)), 0)
          const main = own.find((k) => k.status !== 'void' && k.status !== 'draft')
          return [
            id(c.id), s(c.name), s(c.apellido), s(c.phone), date(c.wedding_date), statuses.get(id(c.status_id)) ?? '', own.map((k) => s(k.folio)).join(', '),
            money(total), money(paid), money(total - paid),
            (pointsByCustomer.get(id(c.id)) ?? []).reduce((a, p) => a + n(p.points), 0), datetime(c.created_at),
            { text: 'Abrir', sheet: sheetOf(c) },
            main ? { text: 'Abrir carpeta', href: contractFolder({ id: n(main.id), folio: s(main.folio), customer_name: customerName(c.id) }) } : null,
          ]
        }),
      },
      ...fichas,
    ])

    // Ventas: un renglón por contrato, por mes de firma.
    onStep?.(`${F}: Ventas`)
    const storeContracts = t('contracts').filter(mine).sort((a, b) => n(a.id) - n(b.id))
    await add(`${F}/Ventas.xlsx`, [
      ...withMonths(
        ['Contrato ID', 'Folio', 'Estado', 'Fecha de firma', 'Clienta ID', 'Clienta', 'Teléfono', 'Fecha de boda', 'Vendedora',
          'Plan', 'Precio de lista', 'Descuento', 'Ajustes de valor', 'Total', 'Pagado', 'Saldo', 'Vestido', 'Accesorios y otros cargos',
          'Comentarios', 'Histórico importado', 'Carpeta de documentos', 'Alta'],
        storeContracts.map((c) => {
          const cid = id(c.id)
          const lines = linesByContract.get(cid) ?? []
          const paid = livePaid(cid)
          const customer = customers.get(id(c.customer_id))
          return {
            month: monthOf(c.signed_at ?? c.created_at),
            cells: [
              cid, s(c.folio), CONTRACT_STATUS[s(c.status)] ?? s(c.status), datetime(c.signed_at), id(c.customer_id),
              customerName(c.customer_id), s(customer?.phone), date(customer?.wedding_date), users.get(id(c.seller_id)) ?? '',
              s(c.plan_name), money(c.list_total_cents), money(c.discount_cents),
              money((adjByContract.get(cid) ?? []).reduce((a, x) => a + n(x.delta_cents), 0)),
              money(c.total_cents), money(paid), money(n(c.total_cents) - paid),
              lines.filter((l) => l.line_kind === 'dress').map((l) => s(l.description)).join(', '),
              lines.filter((l) => l.line_kind !== 'dress').map((l) => s(l.description)).join(', '),
              (commentsByContract.get(cid) ?? []).map((x) => s(x.body)).join(' | '), yesNo(c.imported),
              contractFolder({ id: n(c.id), folio: s(c.folio), customer_name: customerName(c.customer_id) }),
              datetime(c.created_at),
            ],
          }
        }),
      ),
      {
        name: 'Renglones',
        columns: ['Renglón ID', 'Contrato ID', 'Folio', 'Tipo', 'Descripción', 'Artículo ID', 'Precio', 'Agregado después', 'Detalle'],
        rows: t('contract_items').filter((l) => s(contracts.get(id(l.contract_id))?.store_id) === store).map((l) => [
          id(l.id), id(l.contract_id), s(contracts.get(id(l.contract_id))?.folio), LINE[s(l.line_kind)] ?? s(l.line_kind),
          s(l.description), id(l.item_id), money(l.price_cents), datetime(l.added_at), s(l.note),
        ]),
      },
      {
        name: 'Plan de pagos',
        columns: ['Parcialidad ID', 'Contrato ID', 'Folio', 'Número', 'Vence', 'Al recoger', 'Monto', '% pactado'],
        rows: t('installments').filter((i) => s(contracts.get(id(i.contract_id))?.store_id) === store).map((i) => [
          id(i.id), id(i.contract_id), s(contracts.get(id(i.contract_id))?.folio), n(i.seq), date(i.due_date),
          i.due_type === 'on_pickup' ? 'Sí' : '', money(i.amount_cents), pct(i.pct),
        ]),
      },
      {
        name: 'Comentarios',
        columns: ['Comentario ID', 'Fecha', 'Contrato ID', 'Folio', 'Comentario', 'Escribió'],
        rows: t('contract_comments').filter((x) => mine(x) && contracts.has(id(x.contract_id))).map((x) => [
          id(x.id), datetime(x.created_at), id(x.contract_id), s(contracts.get(id(x.contract_id))?.folio), s(x.body), users.get(id(x.created_by)) ?? '',
        ]),
      },
      {
        name: 'Ajustes de valor',
        columns: ['Ajuste ID', 'Fecha', 'Contrato ID', 'Folio', 'Ajuste', 'Total antes', 'Total después', 'Motivo', 'Registró'],
        rows: t('contract_adjustments').filter((x) => mine(x) && contracts.has(id(x.contract_id))).map((a) => [
          id(a.id), datetime(a.created_at), id(a.contract_id), s(contracts.get(id(a.contract_id))?.folio), money(a.delta_cents),
          money(a.total_before_cents), money(a.total_after_cents), s(a.reason), users.get(id(a.created_by)) ?? '',
        ]),
      },
    ])

    // Pagos: por mes del abono, con la ruta de sus comprobantes.
    onStep?.(`${F}: Pagos`)
    const storePayments = t('payments').filter(mine).sort((a, b) => s(a.paid_at).localeCompare(s(b.paid_at)) || n(a.id) - n(b.id))
    await add(`${F}/Pagos.xlsx`, withMonths(
      ['Pago ID', 'Fecha', 'Contrato ID', 'Folio', 'Clienta', 'Monto', 'Forma de pago', 'Folio de nota', 'Cobró', 'Parcialidad ID',
        'Cancelado el', 'Canceló', 'Motivo de cancelación', 'Histórico importado', 'Comprobantes'],
      storePayments.map((p) => {
        const contract = contracts.get(id(p.contract_id))
        return {
          month: monthOf(p.paid_at),
          cells: [
            id(p.id), date(p.paid_at), id(p.contract_id), s(contract?.folio), customerName(contract?.customer_id), money(p.amount_cents),
            METHOD[s(p.method)] ?? s(p.method), s(p.receipt_folio), users.get(id(p.collected_by)) ?? '', id(p.installment_id),
            datetime(p.voided_at), users.get(id(p.voided_by)) ?? '', s(p.void_reason), yesNo(p.imported),
            (filesByPayment.get(id(p.id)) ?? []).map((pf) => inStore(pathById.get(s(pf.file_id)) ?? '', store)).filter(Boolean).join(' | '),
          ],
        }
      }),
    ))

    // Gastos.
    onStep?.(`${F}: Gastos`)
    const storeExpenses = t('expenses').filter(mine).sort((a, b) => s(a.spent_at).localeCompare(s(b.spent_at)) || n(a.id) - n(b.id))
    await add(`${F}/Gastos.xlsx`, withMonths(
      ['Gasto ID', 'Fecha', 'Categoría', 'Monto', 'Pagado a', 'Nota', 'Registró', 'Comprobante', 'Alta'],
      storeExpenses.map((e) => ({
        month: monthOf(e.spent_at),
        cells: [
          id(e.id), date(e.spent_at), s(e.category), money(e.amount_cents), s(e.vendor), s(e.note), users.get(id(e.created_by)) ?? '',
          e.file_id ? inStore(pathById.get(s(e.file_id)) ?? '', store) : '', datetime(e.created_at),
        ],
      })),
    ))

    // El índice: cada foto con su ID completo y el registro al que pertenece.
    const storePhotos = photos.filter((p) => p.store_id === store).sort((a, b) => a.path.localeCompare(b.path))
    await add(`${F}/Índice de fotos.xlsx`, [{
      name: 'Fotos',
      columns: ['Archivo ID', 'Ruta en el respaldo', 'Tipo', 'Artículo ID', 'Contrato ID', 'Folio', 'Pago ID', 'Gasto ID', 'Subida', 'Bytes', 'Formato'],
      rows: storePhotos.map((p) => [
        p.id, inStore(p.path, store), FILE_KIND[p.kind] ?? p.kind, p.item_id, p.contract_id, p.folio ?? '', p.payment_id, p.expense_id,
        datetime(p.created_at), p.bytes, p.mime,
      ]),
    }])
  }

  // Lo que es de todo el negocio.
  onStep?.('Ajustes y bitácora')
  await add('Ajustes.xlsx', [
    rawSheet('Sucursales', t('stores')),
    rawSheet('Usuarias', t('users')),
    rawSheet('Estados de clientas', t('client_statuses')),
    rawSheet('Planes anteriores', t('plans')),
    rawSheet('Comisiones', t('commission_rules')),
    rawSheet('Categorías de gasto', t('expense_categories')),
    rawSheet('Cargos', t('surcharges')),
    rawSheet('Créditos', t('credits')),
  ])
  await add('Bitácora.xlsx', [{
    name: 'Bitácora',
    columns: ['ID', 'Fecha', 'Sucursal', 'Usuaria', 'Qué', 'ID del registro', 'Acción', 'Antes', 'Después'],
    rows: t('audit_log').map((a) => [
      id(a.id), datetime(a.at), STORE_FOLDER[s(a.store_id) as StoreId] ?? s(a.store_id), users.get(id(a.user_id)) ?? '',
      s(a.entity), s(a.entity_id), s(a.action), s(a.before), s(a.after),
    ]),
  }])

  for (const [name, rows] of Object.entries(tables)) {
    files.push({ path: `Datos originales/${name}.csv`, bytes: csv(rows) })
  }
  files.push({ path: 'LEEME.txt', bytes: enc.encode(readme(tables, photos.length, generatedAt)) })

  return { files, photos }
}

function readme(tables: Tables, photoCount: number, at: Date): string {
  const count = (name: string) => (tables[name] ?? []).length
  return `SOY ÚNICA NOVIAS — RESPALDO COMPLETO
Generado: ${at.toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })} (hora de México)

Este archivo contiene TODA la información del sistema, de las dos sucursales,
lista para seguir trabajando en Excel o para cargarla en otro sistema.

────────────────────────────────────────────────────────────────────────────
QUÉ HAY EN CADA CARPETA
────────────────────────────────────────────────────────────────────────────

MTY/ y CDMX/  — una carpeta por sucursal, con lo mismo adentro:

  Inventario.xlsx   Todos los vestidos y accesorios (también vendidos y
                    retirados). Hoja «Fotos»: qué foto es de qué artículo.
  Clientes.xlsx     Hoja «Todo» con todas las clientas; en cada renglón,
                    «Abrir» lleva a la hoja de esa clienta («17 Ana Pérez»), con
                    todo lo suyo: datos, cada contrato con lo que se llevó, su
                    plan de pagos, sus pagos, ajustes de valor, comentarios,
                    documentos (con enlace a la foto), puntos y citas.
                    «Abrir carpeta» abre su carpeta de fotos.
  Ventas.xlsx       Un renglón por contrato: total, pagado, saldo, plan,
                    comentarios. «Todo» + una hoja por mes de firma. También
                    «Renglones» (vestido, accesorios, envíos, ajustes), «Plan de pagos»,
                    «Comentarios» y «Ajustes de valor» (cada cambio de total
                    con su motivo).
  Pagos.xlsx        Cada abono, también los cancelados (con su motivo).
                    «Todo» + una hoja por mes. La última columna dice dónde está
                    la foto del comprobante.
  Gastos.xlsx       Cada gasto. «Todo» + una hoja por mes, con su comprobante.
  Índice de fotos.xlsx
                    Cada foto: su ID completo, dónde está y a qué registro
                    pertenece (artículo, contrato, pago o gasto).
  Fotos/
    Inventario/<código> - <modelo> [ID n]/      fotos del artículo n
    Clientes/<clienta> - <folio> [ID n]/        contrato, hoja de medidas,
                                                ajustes, entrega y comprobantes
                                                de pago del contrato n
    Gastos/<AAAA-MM>/                           comprobantes de gasto del mes
    Sin asignar/                                fotos subidas que nunca se
                                                amarraron a ningún registro

Ajustes.xlsx      Sucursales, usuarias (sin NIP), estados de clientas, planes de
                  pago anteriores, comisiones, categorías de gasto, cargos y créditos.
Bitácora.xlsx     Quién cambió qué y cuándo, desde el primer día.
Datos originales/ Cada tabla de la base de datos, tal cual, en CSV (UTF-8).
                  Es lo que necesita quien vaya a cargar esto en otro sistema.

────────────────────────────────────────────────────────────────────────────
CÓMO SE CONECTA TODO (para quien lo cargue en otro sistema)
────────────────────────────────────────────────────────────────────────────

· Cada registro tiene su ID («Contrato ID», «Clienta ID», «Pago ID»…). Son los
  mismos números que en «Datos originales» y en los nombres de las carpetas
  («[ID 17]» = contrato 17).
· Cada foto termina en «[F-xxxxxxxx]»: los primeros 8 caracteres de su
  «Archivo ID». El ID completo y su registro están en «Índice de fotos.xlsx».
· El dinero en los Excel está en pesos. En «Datos originales» está en
  centavos (columnas *_cents): 150000 = $1,500.00.
· Las fechas con hora están en hora de México en los Excel y en UTC en
  «Datos originales».
· Puntos: 1 punto = $1. El saldo de una clienta es la suma de sus movimientos.

Contenido: ${count('customers')} clientas · ${count('contracts')} contratos · ${count('payments')} pagos ·
${count('expenses')} gastos · ${count('items')} artículos · ${photoCount} fotos.
`
}
