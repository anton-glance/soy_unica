import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ApiError, get, post } from '../lib/api'
import { dateMX, dateTimeMX, formatPhoneMX, money, parseMoney } from '../lib/format'
import { useSession } from '../lib/session'
import { todayLocal } from '../lib/period'
import { NO_DATES, activeRanges, inRanges, localDate, toggle, type DateFilter } from '../lib/clientFilter'
import { useNavigate } from '../lib/router'
import { ColumnFilter, DateColumnFilter, FilterOption } from '../components/ColumnFilter'
import { CustomerFields, readCustomer } from '../components/CustomerFields'
import { SortHeader } from '../components/SortHeader'
import { ActionButton } from '../components/ActionButton'
import { PhotoCapture } from '../components/PhotoCapture'
import { PlanBuilder, planFrom, planKey, readPlan } from '../components/PlanBuilder'
import { PrintOverlay } from '../components/PrintOverlay'
import type { PhotoKind } from '../lib/image'
import { Field } from '../components/Field'
import { Dialog, DialogCancel } from '../components/Dialog'
import { useFormDirty, useUnsaved } from '../lib/unsaved'
import { IconButton } from '../components/IconButton'
import { Screen } from '../components/Screen'
import { SESSION_KEY, LOST_REASONS } from './SalesSession'
import { STAGE_LABEL } from './Tiles'
import { RowDelete } from '../components/RowDelete'
import { ContractLines, type ContractLine } from './ContractLines'
import { EditCustomer, StatusSelect, type ClientStatusOption } from './ClientStatus'
import { PrintContrato } from './PrintContrato'
import { PrintMedidas } from './PrintMedidas'
import { shownPct } from '../../shared/plan'
import { ContractLog, ContractTotal, PointsPanel, type Adjustment, type TimelineEntry } from './ClientExtras'
import { ScrollTable } from '../components/ScrollTable'
import { DateInput } from '../components/DateInput'

const LOST_LABEL: Record<string, string> = Object.fromEntries(LOST_REASONS.map((r) => [r.value, r.label]))

interface ClientRow {
  customer_id: number; name: string; apellido: string; phone: string
  registrada: string; wedding_date: string | null
  status_id: number | null; status_name: string | null
  session_id: number | null; session_stage: string | null; closed_at_stage: string | null
  outcome: string | null; closed_at: string | null
  folio: string | null; contract_status: string | null; contract_session_id: number | null
  total_cents: number; paid_cents: number; balance_cents: number
  unsigned: number; measured: number
}

const SOLD_STATUSES = new Set(['active', 'paid', 'delivered'])

/**
 * Hasta dónde va cada clienta («Avance»), calculado solo — el «Estado» es
 * aparte y se pone a mano. Antes la tabla sólo decía
 * la fecha de la boda, que no dice nada de dónde va la venta. La etapa de la
 * sesión cuenta hasta dónde llegó; el contrato y lo pagado, de ahí en
 * adelante. Es el avance real, no si al final compró o no: una sesión perdida
 * que sí llegó a la hoja de medidas se sigue viendo como «Hoja de medidas».
 */
type ClientStatus = 'pendiente' | 'medidas' | 'firmado' | 'parcial' | 'completo' | 'entregado'
const STATUS_LABEL: Record<ClientStatus, string> = {
  pendiente: 'Pendiente', medidas: 'Hoja de medidas', firmado: 'Contrato firmado',
  parcial: 'Pago parcial', completo: 'Pago completo', entregado: 'Entregado',
}
const STATUS_TONE: Record<ClientStatus, string> = {
  pendiente: 'mute', medidas: 'warn', firmado: 'warn', parcial: 'warn', completo: 'ok', entregado: 'ok',
}
// De aquí en adelante la hoja de medidas ya se firmó, sea cual sea cómo terminó.
const MEASURED_STAGES = new Set(['sheet_signed', 'terms', 'contract_printed', 'signed', 'payment', 'closed'])

function clientStatus(row: ClientRow): ClientStatus {
  if (row.contract_status === 'delivered') return 'entregado'
  if (row.contract_status === 'active' || row.contract_status === 'paid') {
    if (row.total_cents > 0 && row.balance_cents <= 0) return 'completo'
    if (row.paid_cents > 0) return 'parcial'
    // La ficha nace activa: sólo dice «firmado» cuando ya está la foto firmada.
    if (row.unsigned) return row.measured ? 'medidas' : 'pendiente'
    return 'firmado'
  }
  const stage = row.session_stage === 'closed' ? row.closed_at_stage : row.session_stage
  return stage && MEASURED_STAGES.has(stage) ? 'medidas' : 'pendiente'
}

/** Columns sortable client-side: the list is capped at a few hundred rows. */
const COLS = [
  ['name', 'Nombre'], ['phone', 'Teléfono'], ['registrada', 'Registrada'],
  ['status_name', 'Estado'], ['status', 'Avance'], ['total_cents', 'Total'], ['balance_cents', 'Saldo'],
] as const

export function ClientsModule() {
  const navigate = useNavigate()
  const [view, setView] = useState<{ at: 'list' } | { at: 'contract'; folio: string; payments?: boolean } | { at: 'new' } | { at: 'client'; id: number }>(() => {
    const params = new URLSearchParams(window.location.search)
    const folio = params.get('folio')
    const cliente = params.get('cliente')
    if (folio) return { at: 'contract', folio, payments: params.get('ver') === 'pagos' }
    if (cliente) return { at: 'client', id: Number(cliente) }
    return { at: 'list' }
  })

  if (view.at === 'contract') {
    // Desde «Todos los pagos» se abre en sus abonos, y se regresa a esa lista.
    const fromPayments = view.payments === true
    return <ContractView folio={view.folio} atPayments={fromPayments} onBack={() => (fromPayments ? navigate('/pagos-todos') : setView({ at: 'list' }))} />
  }
  if (view.at === 'new') {
    return <NewClient onBack={() => setView({ at: 'list' })} onCreated={(folio) => setView({ at: 'contract', folio })} />
  }
  if (view.at === 'client') return <ClientDetail customerId={view.id} onBack={() => setView({ at: 'list' })} />

  return (
    <ClientList
      onBack={() => navigate('/')}
      onNew={() => setView({ at: 'new' })}
      onOpen={(row) => {
        // Un borrador sin sesión es una ficha de antes: al abrirla se activa.
        const cardDraft = row.contract_status === 'draft' && row.contract_session_id === null
        if (row.folio && (cardDraft || SOLD_STATUSES.has(row.contract_status ?? ''))) setView({ at: 'contract', folio: row.folio })
        else setView({ at: 'client', id: row.customer_id })
      }}
    />
  )
}

const STATUS_ORDER: ClientStatus[] = ['pendiente', 'medidas', 'firmado', 'parcial', 'completo', 'entregado']

function ClientList({ onBack, onNew, onOpen }: { onBack: () => void; onNew: () => void; onOpen: (row: ClientRow) => void }) {
  const [q, setQ] = useState('')
  // Los embudos: cada columna deja marcar varias opciones. `0` = sin estado.
  const [dates, setDates] = useState<DateFilter>(NO_DATES)
  const [labels, setLabels] = useState<number[]>([])
  const [stages, setStages] = useState<ClientStatus[]>([])
  const [sort, setSort] = useState<string>('registrada')
  const [dir, setDir] = useState<'asc' | 'desc'>('desc')
  const [results, setResults] = useState<ClientRow[]>([])
  const [error, setError] = useState<string | null>(null)
  const { me } = useSession()
  const owner = me?.role === 'owner'
  const [reload, setReload] = useState(0)
  const [statuses, setStatuses] = useState<ClientStatusOption[]>([])

  const today = todayLocal()
  const ranges = activeRanges(dates, today)
  const filtered = ranges.length > 0 || labels.length > 0 || stages.length > 0

  useEffect(() => {
    // `stale` descarta la respuesta de una búsqueda vieja que llegue después de
    // la nueva: si no, una consulta lenta pisaba los resultados de lo último
    // que se tecleó.
    let stale = false
    const timer = window.setTimeout(() => {
      void get<{ results: ClientRow[]; statuses: ClientStatusOption[] }>(`/clients?q=${encodeURIComponent(q.trim())}${filtered ? '&all=1' : ''}`)
        .then(({ data }) => { if (!stale) { setResults(data.results); setStatuses(data.statuses); setError(null) } })
        .catch((err: Error) => { if (!stale) setError(err.message) })
    }, 200)
    return () => { stale = true; window.clearTimeout(timer) }
  }, [q, reload, filtered])

  const shown = results.filter((r) =>
    inRanges(localDate(r.registrada), ranges) &&
    (labels.length === 0 || labels.includes(r.status_id ?? 0)) &&
    (stages.length === 0 || stages.includes(clientStatus(r))))
  const clear = () => { setDates(NO_DATES); setLabels([]); setStages([]) }
  const sorted = [...shown].sort((a, b) => {
    if (sort === 'status') {
      const cmp = STATUS_ORDER.indexOf(clientStatus(a)) - STATUS_ORDER.indexOf(clientStatus(b))
      return dir === 'asc' ? cmp : -cmp
    }
    const va = a[sort as keyof ClientRow] ?? ''
    const vb = b[sort as keyof ClientRow] ?? ''
    const cmp = typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb))
    return dir === 'asc' ? cmp : -cmp
  })

  const filters: Partial<Record<string, ReactNode>> = {
    registrada: (
      <DateColumnFilter label="Registrada" value={dates} onChange={setDates} />
    ),
    status_name: (
      <ColumnFilter label="Estado" active={labels.length > 0} onClear={() => setLabels([])}>
        {[...statuses, { id: 0, name: 'Sin estado' }].map((s) => (
          <FilterOption key={s.id} label={s.name} checked={labels.includes(s.id)} onToggle={() => setLabels(toggle(labels, s.id))} />
        ))}
      </ColumnFilter>
    ),
    status: (
      <ColumnFilter label="Avance" active={stages.length > 0} onClear={() => setStages([])}>
        {STATUS_ORDER.map((st) => (
          <FilterOption key={st} label={STATUS_LABEL[st]} checked={stages.includes(st)} onToggle={() => setStages(toggle(stages, st))} />
        ))}
      </ColumnFilter>
    ),
  }

  return (
    // El título vive en la barra de arriba, como en Inventario.
    <Screen
      title="Clientes" onBack={onBack} backLabel="Regresar al inicio"
      right={<button type="button" className="btn-main" onClick={onNew}>Agregar<span className="wide-only"> clienta</span></button>}
    >
      <div className="wrap">
        {error && <p className="err">{error}</p>}

        <div className="inv-bar">
          <div className="field" style={{ flex: 1, minWidth: 260 }}>
            <label htmlFor="cq">Buscar</label>
            <input id="cq" type="text" value={q} onChange={(e) => setQ(e.target.value)} autoComplete="off" />
          </div>
          <a className="btn-quiet" href="/api/clients/export">Exportar CSV</a>
        </div>

        {/* Siempre está, para que la tabla no se mueva al poner un filtro. */}
        <p className="muted filter-note">
          {sorted.length} de {results.length} clientas
          {filtered && <button type="button" className="btn-link btn-link--small" onClick={clear}>Quitar filtros</button>}
        </p>

        <ScrollTable>
          <table className="tbl tbl--clients">
            <thead>
              <tr>
                {COLS.map(([key, label]) => (
                  <SortHeader key={key} label={label} filter={filters[key]} shrink={key === 'name' ? 1 : key === 'phone' ? 2 : undefined} dir={sort === key ? dir : null} onSort={(next) => { setSort(key); setDir(next) }} />
                ))}
                {owner && <th aria-label="Eliminar" />}
              </tr>
            </thead>
            <tbody>
              {sorted.map((row) => {
                const status = clientStatus(row)
                return (
                <tr key={row.customer_id} onClick={() => onOpen(row)}>
                  <td className="model" title={[row.name, row.apellido].filter(Boolean).join(' ')}>{[row.name, row.apellido].filter(Boolean).join(' ') || 'Sin nombre'}</td>
                  <td className="mono">{formatPhoneMX(row.phone)}</td>
                  <td className="mono">{dateMX(localDate(row.registrada))}</td>
                  <td className="status-cell" onClick={(e) => e.stopPropagation()}>
                    <StatusSelect
                      key={`${row.customer_id}:${row.status_id}`}
                      customerId={row.customer_id} value={row.status_id} statuses={statuses}
                      onChanged={() => setReload((k) => k + 1)}
                    />
                  </td>
                  <td><span className={`bdg ${STATUS_TONE[status]}`}>{STATUS_LABEL[status]}</span></td>
                  <td className="mono">{row.total_cents > 0 ? money(row.total_cents) : '—'}</td>
                  <td className="mono">{row.balance_cents > 0 ? money(row.balance_cents) : row.total_cents > 0 ? 'liquidado' : '—'}</td>
                  {owner && <RowDelete path={`/clients/${row.customer_id}`} onDeleted={() => setReload((k) => k + 1)} />}
                </tr>
                )
              })}
              {sorted.length === 0 && (
                <tr>
                  <td colSpan={COLS.length + (owner ? 1 : 0)} className="tbl__empty">
                    {filtered ? 'Nada coincide con esos filtros.' : 'Nada coincide con esa búsqueda.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </ScrollTable>
      </div>
    </Screen>
  )
}

// ──────────────────────────────────────────────────────── clienta nueva ──
/** La ficha en blanco: sus datos la registran y abren su ficha, lista para llenarse. */
function NewClient({ onBack, onCreated }: { onBack: () => void; onCreated: (folio: string) => void }) {
  const form = useRef<HTMLFormElement>(null)
  useUnsaved(useFormDirty(form))
  return (
    <Screen title="Clienta nueva" onBack={onBack} backLabel="Regresar a la búsqueda">
      <div className="wrap">
        <form ref={form} className="panel" onSubmit={(e) => e.preventDefault()}>
          <h3 className="panel__title">Datos</h3>
          <CustomerFields />
          <div className="panel-actions">
            <ActionButton onAction={async () => {
              const { folio } = await post<{ folio: string }>('/clients', readCustomer(form.current as HTMLFormElement))
              onCreated(folio)
            }}>
              Guardar y abrir su ficha
            </ActionButton>
          </div>
        </form>
      </div>
    </Screen>
  )
}

/** El primer bloque de una ficha: sus datos en columna y «Editar» abajo a la derecha. */
function DatosPanel({ rows, customerId, statusId, statuses, onStatus, onEdit }: {
  rows: [string, string][]; customerId?: number; statusId: number | null
  statuses: ClientStatusOption[]; onStatus: () => void; onEdit: () => void
}) {
  return (
    <div className="panel">
      <h3 className="panel__title">Datos</h3>
      <dl className="datos">
        {rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        {customerId !== undefined && (
          <div>
            <dt>Estado</dt>
            <dd><StatusSelect key={`${customerId}:${statusId}`} customerId={customerId} value={statusId} statuses={statuses} onChanged={onStatus} /></dd>
          </div>
        )}
      </dl>
      {customerId !== undefined && (
        <div className="datos__foot"><button type="button" className="btn-link" onClick={onEdit}>Editar</button></div>
      )}
    </div>
  )
}

// ─────────────────────────────────────────────── el contrato, con pagos ──
interface Coverage {
  id: number; seq: number; due_type: 'fixed' | 'on_pickup'; due_date: string | null
  amount_cents: number; applied_cents: number; remaining_cents: number; status: string
}
interface Detail {
  contract: { id: number; folio: string; status: string; session_id: number | null; plan_name: string | null; total_cents: number; discount_cents: number; imported: number; notes: string | null }
  customer: { id: number; name: string; apellido: string; phone: string; wedding_date: string | null; status_id: number | null } | null
  lines: ContractLine[]
  installments: { id: number; pct: number | null; amount_cents: number; due_type: 'fixed' | 'on_pickup'; due_date: string | null }[]
  progress: { action: string; label: string; at: string | null; problem: string | null }[]
  payments: { id: number; paid_at: string; amount_cents: number; method: string; receipt_folio: string | null; voided_at: string | null; void_reason: string | null }[]
  documents: { id: string; kind: string; label: string | null; created_at: string; payment_id: number | null }[]
  ledger: { total_cents: number; paid_cents: number; balance_cents: number; coverage: Coverage[]; next_due: Coverage | null; overdue: Coverage[] }
  seller: { name: string } | null
  hotel: { days_charged: number; amount_cents: number }
  late_fee: { months_overdue: number; lose_discount_cents: number; monthly_fee_cents: number } | null
  adjustments: Adjustment[]
  points_balance: number
  timeline: TimelineEntry[]
}

const METHOD_LABEL: Record<string, string> = { cash: 'Efectivo', transfer: 'Transferencia', points: 'Puntos' }

function ContractView({ folio, atPayments, onBack }: {
  folio: string
  /** Abre la ficha en sus abonos. */
  atPayments: boolean
  onBack: () => void
}) {
  const { me } = useSession()
  const navigate = useNavigate()
  const [detail, setDetail] = useState<Detail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [dialog, setDialog] = useState<'customer' | 'plan' | 'document' | null>(null)
  const [voiding, setVoiding] = useState<Detail['payments'][number] | null>(null)
  const paymentsPanel = useRef<HTMLDivElement>(null)
  const [printing, setPrinting] = useState<'contrato' | 'medidas' | null>(null)
  const [statuses, setStatuses] = useState<ClientStatusOption[]>([])

  const [amount, setAmount] = useState('')
  const [amountFocused, setAmountFocused] = useState(false)
  const [paidAt, setPaidAt] = useState(() => todayLocal())
  const [method, setMethod] = useState<'cash' | 'transfer' | 'points'>('cash')
  const [points, setPoints] = useState<number | null>(null)
  const [receipt, setReceipt] = useState('')
  const [fileIds, setFileIds] = useState<string[]>([])
  const [photoKey, setPhotoKey] = useState(0)
  const [photoMissing, setPhotoMissing] = useState(false)
  useUnsaved(Boolean(amount || receipt || fileIds.length > 0))

  const load = useCallback(async () => {
    try {
      const { data } = await get<Detail>(`/contracts/${encodeURIComponent(folio)}`)
      setDetail(data)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo cargar el contrato.')
    }
  }, [folio])

  useEffect(() => { void load() }, [load])
  const ready = detail !== null
  useEffect(() => { if (ready && atPayments) paymentsPanel.current?.scrollIntoView() }, [ready, atPayments])
  useEffect(() => {
    void get<{ statuses: ClientStatusOption[] }>('/clients/statuses').then(({ data }) => setStatuses(data.statuses)).catch(() => undefined)
  }, [])

  function say(message: string) {
    setToast(message)
    window.setTimeout(() => setToast(null), 5000)
  }
  const saved = async (message: string) => { await load(); say(message) }

  // «Monto recibido» empieza en blanco: lo teclea quien cobra. Sólo la fecha
  // viene llena (hoy).
  const next = detail?.ledger.next_due ?? null

  if (error) {
    return <Screen title="Clientes" onBack={onBack} backLabel="Regresar a la búsqueda"><div className="wrap"><p className="err">{error}</p></div></Screen>
  }
  if (!detail) {
    return <Screen title="Clientes" onBack={onBack} backLabel="Regresar a la búsqueda" center><span className="spinner" aria-hidden="true" /></Screen>
  }

  const bride = `${detail.customer?.name ?? ''} ${detail.customer?.apellido ?? ''}`.trim()
  const cents = parseMoney(amount) ?? 0
  const planned = next?.remaining_cents ?? 0
  // Sin nada cobrado todavía no está liquidada: se le puede recibir un anticipo.
  const settled = !next && detail.ledger.total_cents > 0 && detail.ledger.balance_cents <= 0
  // Con puntos no hay foto: el comprobante es el movimiento de puntos. Sólo
  // pesos completos (1 punto = $1) y nunca más de lo que tiene.
  const pointsBalance = points ?? detail.points_balance
  const pointsProblem = method !== 'points' ? null
    : cents % 100 !== 0 ? 'Con puntos sólo se pagan pesos completos.'
    : cents / 100 > pointsBalance ? `Tiene ${pointsBalance} puntos: alcanza para ${money(pointsBalance * 100)}.`
    : null
  // El botón aparece en cuanto hay monto; la falta de foto se dice al tocarlo.
  const canPay = !settled && cents > 0 && (method !== 'points' || pointsProblem === null)

  const signed = ['active', 'paid', 'delivered'].includes(detail.contract.status)
  // Se lleva en la ficha, sin sesión de venta.
  const card = detail.contract.session_id === null && detail.contract.imported === 0
  const docOf = (kind: string) => detail.documents.find((d) => d.kind === kind && !d.label)
  const named = detail.documents.filter((d) => d.label)
  const receipts = detail.documents.filter((d) => d.kind === 'receipt')

  const facts: [string, string][] = [
    ['Nombre', bride || 'Sin nombre'],
    ['Teléfono', detail.customer?.phone ? formatPhoneMX(detail.customer.phone) : '—'],
    ['Fecha del evento', detail.customer?.wedding_date ? dateMX(detail.customer.wedding_date) : '—'],
    ['Contrato', detail.contract.folio],
    ...(detail.contract.imported === 1 ? [['Origen', 'Histórico, del libro de pagos'] as [string, string]] : []),
  ]

  if (printing) {
    return (
      <PrintOverlay>
        {printing === 'contrato'
          ? <PrintContrato folio={detail.contract.folio} onBack={() => setPrinting(null)} />
          : <PrintMedidas folio={detail.contract.folio} onBack={() => setPrinting(null)} />}
      </PrintOverlay>
    )
  }

  return (
    <Screen
      title={bride || 'Sin nombre'}
      onBack={onBack}
      backLabel="Regresar a la búsqueda"
      onClose={() => navigate('/')}
      closeLabel="Ir al inicio"
    >
      <div className="wrap">
        <DatosPanel
          rows={facts} customerId={detail.customer?.id} statusId={detail.customer?.status_id ?? null}
          statuses={statuses} onStatus={() => void load()} onEdit={() => setDialog('customer')}
        />

        <div className="panel">
          <ContractLines
            folio={detail.contract.folio} lines={detail.lines} adjustments={detail.adjustments} total={detail.ledger.total_cents}
            editable={signed} card={card} onChange={saved}
            title={card ? 'Lo que se lleva' : undefined}
          />
          <ContractTotal
            folio={detail.contract.folio}
            total={detail.ledger.total_cents}
            paid={detail.ledger.paid_cents}
            canAdjust={signed}
            onDone={saved}
          />
        </div>

        {detail.customer && <PointsPanel key={`${detail.customer.id}:${detail.points_balance}`} customerId={detail.customer.id} onChange={setPoints} onSaved={load} />}

        <div className="panel">
          <div className="inv-head" style={{ marginBottom: 'var(--space-6)' }}>
            <h3 style={{ margin: 0 }}>Plan de pago{detail.contract.plan_name ? ` · ${detail.contract.plan_name}` : ''}</h3>
            {signed && (
              <button type="button" className="btn-quiet" onClick={() => setDialog('plan')}>{detail.contract.plan_name ? 'Cambiar plan' : 'Armar plan'}</button>
            )}
          </div>
          {detail.ledger.coverage.length === 0 && <p className="muted">Sin plan de pago registrado.</p>}
          {detail.ledger.coverage.length > 0 && <table className="sched">
            <thead><tr><th>Pago</th><th>Vence</th><th>Monto</th><th>Estado</th></tr></thead>
            <tbody>
              {detail.ledger.coverage.map((row, i) => {
                const agreed = detail.installments[i]
                const pct = agreed ? shownPct(agreed, detail.ledger.total_cents, detail.installments.length) : null
                return (
                <tr key={row.id} className={next?.id === row.id ? 'due' : ''}>
                  <td>{row.seq} de {detail.ledger.coverage.length}</td>
                  <td>{row.due_type === 'on_pickup' ? 'Al recoger' : dateMX(row.due_date)}</td>
                  <td className="mono">
                    {money(row.amount_cents)}{pct !== null && <span className="muted"> ({pct}%)</span>}
                    {row.applied_cents > 0 && row.remaining_cents > 0 && (
                      <><br /><span className="muted">faltan {money(row.remaining_cents)}</span></>
                    )}
                  </td>
                  <td>
                    {row.remaining_cents === 0
                      ? <span className="state">cubierta</span>
                      : row.status === 'overdue'
                        ? <span className="state late">vencida</span>
                        : next?.id === row.id
                          ? <span className="state late">toca ahora</span>
                          : <span className="state wait">pendiente</span>}
                  </td>
                </tr>
                )
              })}
            </tbody>
          </table>}

          <p className="big-figure">
            Saldo: <span className="mono">{money(detail.ledger.balance_cents)}</span>
          </p>

          {detail.ledger.overdue.length > 0 && detail.late_fee && me?.role === 'owner' && (
            <p className="note">
              Recargo posible: perder el descuento ({money(detail.late_fee.lose_discount_cents)}) o{' '}
              {money(detail.late_fee.monthly_fee_cents)} por {detail.late_fee.months_overdue}{' '}
              {detail.late_fee.months_overdue === 1 ? 'mes' : 'meses'}.
            </p>
          )}

          {detail.hotel.days_charged > 0 && (
            <p className="pill pill--clay" style={{ marginTop: 'var(--space-8)' }}>
              Hotel de vestido: {detail.hotel.days_charged} días fuera de la ventana libre · {money(detail.hotel.amount_cents)}
            </p>
          )}
        </div>

        {settled ? (
          <div className="panel"><p className="state">Contrato liquidado.</p></div>
        ) : (
          <div className="panel">
            <h3 style={{ marginBottom: 'var(--space-8)' }}>Nuevo pago</h3>

            <div className="two">
              <Field label="Monto recibido">
                {(id) => (
                  <input
                    id={id} type="text" inputMode="decimal" className="money"
                    value={amountFocused || parseMoney(amount) === null || amount.trim() === '' ? amount : money(parseMoney(amount) as number)}
                    onFocus={() => setAmountFocused(true)}
                    onBlur={() => setAmountFocused(false)}
                    onChange={(e) => setAmount(e.target.value)}
                  />
                )}
              </Field>
              <Field label="Fecha">{(id) => <DateInput id={id} value={paidAt} onChange={(e) => setPaidAt(e.target.value)} />}</Field>
            </div>

            {cents > 0 && planned > 0 && cents < planned && (
              <p className="state late" style={{ marginBottom: 'var(--space-9)' }}>
                Es menos que la parcialidad. Va a quedar cubierta a medias, con {money(planned - cents)} pendientes.
              </p>
            )}
            {cents > planned && planned > 0 && (
              <p className="state" style={{ marginBottom: 'var(--space-9)' }}>
                Es más que la parcialidad. La diferencia se corre a la siguiente.
              </p>
            )}

            <div className="two">
              <Field label="Forma de pago">
                {(id) => (
                  <select id={id} value={method} onChange={(e) => setMethod(e.target.value as 'cash' | 'transfer' | 'points')}>
                    <option value="cash">Efectivo</option>
                    <option value="transfer">Transferencia</option>
                    <option value="points" disabled={pointsBalance <= 0}>Puntos ({pointsBalance.toLocaleString('es-MX')} disponibles)</option>
                  </select>
                )}
              </Field>
              <Field label="Folio de la nota">{(id) => <input id={id} type="text" value={receipt} onChange={(e) => setReceipt(e.target.value)} />}</Field>
            </div>

            {method === 'points' ? (
              <p className={pointsProblem ? 'state late' : 'state'}>
                {pointsProblem ?? `Se descuentan ${(cents / 100).toLocaleString('es-MX')} puntos. Quedan ${(pointsBalance - cents / 100).toLocaleString('es-MX')}.`}
              </p>
            ) : (
            <div className="field">
              <label>Comprobante (obligatorio)</label>
              <PhotoCapture
                key={photoKey}
                kind="receipt"
                contractId={detail.contract.id}
                label="Tomar foto de la nota"
                hideIdleLabel
                invalid={photoMissing && fileIds.length === 0}
                onUploaded={(id) => { setFileIds((ids) => [...ids, id]); setPhotoMissing(false) }}
              />
            </div>
            )}

            {cents > 0 && (
            <div className="panel-actions panel-actions--stack">
              <ActionButton
                disabled={!canPay}
                done="Pago registrado"
                onAction={async () => {
                  if (method !== 'points' && fileIds.length === 0) {
                    setPhotoMissing(true)
                    throw new ApiError('Falta la foto del comprobante.', 400, 'photo_missing')
                  }
                  await post('/payments', {
                    folio: detail.contract.folio,
                    amount_cents: cents,
                    paid_at: paidAt,
                    method,
                    receipt_folio: receipt || undefined,
                    installment_id: next?.id,
                    file_ids: fileIds,
                  })
                  setFileIds([])
                  setReceipt('')
                  setAmount('')
                  setPhotoMissing(false)
                  setPhotoKey((k) => k + 1)
                  if (method === 'points') { setPoints(pointsBalance - cents / 100); setMethod('cash') }
                  const left = detail.ledger.balance_cents - cents
                  await load()
                  setToast(
                    left > 0 || detail.ledger.total_cents === 0
                      ? `Pago de ${money(cents)} registrado.${left > 0 ? ` Saldo ${money(left)}.` : ''}`
                      : `Pago de ${money(cents)} registrado. Contrato liquidado.`,
                  )
                  window.setTimeout(() => setToast(null), 5000)
                }}
              >
                {`Registrar pago de ${money(cents)}`}
              </ActionButton>
            </div>
            )}
          </div>
        )}

        <div className="panel panel--target" ref={paymentsPanel}>
          <h3 style={{ marginBottom: 'var(--space-6)' }}>Abonos registrados</h3>
          {detail.payments.length === 0 && <p className="muted">Todavía no hay abonos.</p>}
          <div className="hist">
            {detail.payments.map((p) => (
              <div key={p.id} style={{ opacity: p.voided_at ? .5 : 1 }}>
                <span>
                  {dateMX(p.paid_at)} · {METHOD_LABEL[p.method] ?? p.method}
                  {p.receipt_folio && ` · nota ${p.receipt_folio}`}
                  {p.voided_at && <><br /><span className="muted">Cancelado: {p.void_reason}</span></>}
                </span>
                <span className="row" style={{ alignItems: 'center' }}>
                  <span className="mono" style={{ textDecoration: p.voided_at ? 'line-through' : undefined }}>{money(p.amount_cents)}</span>
                  {me?.role === 'owner' && !p.voided_at && (
                    <button type="button" className="btn-link btn-link--small" onClick={() => setVoiding(p)}>Cancelar</button>
                  )}
                </span>
              </div>
            ))}
          </div>
        </div>

        {signed && (
          <div className="panel">
            <h3 style={{ marginBottom: 'var(--space-6)' }}>Avance del vestido</h3>
            <div className="hist">
              {detail.progress.map((step) => (
                <div key={step.action}>
                  <span>{step.label}</span>
                  {step.at
                    ? <span className="state">{dateMX(step.at.slice(0, 10))}</span>
                    : step.problem
                      ? <span className="muted progress-wait">{step.problem}</span>
                      : (
                        <ActionButton className="btn-quiet" onAction={async () => {
                          await post(`/contracts/${encodeURIComponent(detail.contract.folio)}/progress`, { action: step.action })
                          await saved(`${step.label}: registrado.`)
                        }}>
                          Registrar
                        </ActionButton>
                      )}
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="panel">
          <div className="inv-head" style={{ marginBottom: 'var(--space-8)' }}>
            <h3 style={{ margin: 0 }}>Documentos</h3>
            <button type="button" className="btn-quiet" onClick={() => setDialog('document')}>Agregar<span className="wide-only"> documento</span></button>
          </div>
          <div className="docs">
            <DocCard label="Hoja de medidas" doc={docOf('measurement_sheet')} kind="measurement_sheet" contractId={detail.contract.id} onUploaded={load} onPrint={() => setPrinting('medidas')} />
            <DocCard label="Contrato" doc={docOf('contract')} kind="contract" contractId={detail.contract.id} onUploaded={load} onPrint={() => setPrinting('contrato')} />
            <DocCard label="Ajustes de medidas" doc={docOf('adjustments')} kind="adjustments" contractId={detail.contract.id} onUploaded={load} />
            <DocCard label="Entrega del vestido" doc={docOf('delivery')} kind="delivery" contractId={detail.contract.id} onUploaded={load} />
            {named.map((doc) => (
              <DocCard
                key={doc.id} label={doc.label ?? ''} doc={doc}
                onRemove={async () => {
                  await post(`/contracts/${encodeURIComponent(detail.contract.folio)}/documents/${doc.id}/remove`)
                  await saved('Documento quitado.')
                }}
              />
            ))}
            {/* Item 20: el comprobante de cada pago también es un documento —
                antes se subía y quedaba invisible aquí, sólo dentro del abono. */}
            {receipts.map((doc) => {
              const payment = detail.payments.find((p) => p.id === doc.payment_id)
              return (
                <DocCard
                  key={doc.id}
                  label="Pago registrado"
                  doc={doc}
                  // Uno eliminado ya no viene en la lista, pero su foto sigue aquí.
                  cancelled={payment ? payment.voided_at !== null : doc.payment_id !== null}
                  note={[payment && money(payment.amount_cents), payment?.receipt_folio && `nota ${payment.receipt_folio}`].filter(Boolean).join(' · ')}
                />
              )
            })}
          </div>
        </div>

        <ContractLog folio={detail.contract.folio} timeline={detail.timeline} />
      </div>
      {toast && <div className="toast">{toast}</div>}

      {voiding && (
        <VoidPayment payment={voiding} onClose={() => setVoiding(null)} onVoided={async () => { setVoiding(null); await saved('Abono cancelado. El renglón se queda a la vista.') }} />
      )}
      {dialog === 'customer' && detail.customer && (
        <EditCustomer customer={detail.customer} onClose={() => setDialog(null)} onSaved={async () => { setDialog(null); await saved('Datos guardados.') }} />
      )}
      {dialog === 'plan' && (
        <EditPlan detail={detail} onClose={() => setDialog(null)} onSaved={async () => { setDialog(null); await saved('Plan de pago cambiado.') }} />
      )}
      {dialog === 'document' && (
        <AddDocument contractId={detail.contract.id} onClose={() => setDialog(null)} onUploaded={load} />
      )}
    </Screen>
  )
}

/** Cancelar un abono pide su motivo: queda en el historial. */
function VoidPayment({ payment, onClose, onVoided }: { payment: Detail['payments'][number]; onClose: () => void; onVoided: () => Promise<void> }) {
  const [reason, setReason] = useState('')
  return (
    <Dialog
      title={`Cancelar el abono de ${money(payment.amount_cents)}`} onCancel={onClose} dirty={reason.trim() !== ''} closeLabel="Regresar" narrow
      actions={
        <>
          <DialogCancel>Regresar</DialogCancel>
          <ActionButton
            disabled={!reason.trim()} done="Cancelado"
            onAction={async () => { await post(`/payments/${payment.id}/void`, { reason: reason.trim() }); await onVoided() }}
          >
            Cancelar abono
          </ActionButton>
        </>
      }
    >
      <Field label="¿Por qué se cancela? (obligatorio)">
        {(id) => <textarea id={id} autoFocus value={reason} onChange={(e) => setReason(e.target.value)} />}
      </Field>
    </Dialog>
  )
}

/** El plan de esta clienta, en cualquier momento. Los abonos ya hechos se quedan. */
function EditPlan({ detail, onClose, onSaved }: { detail: Detail; onClose: () => void; onSaved: () => Promise<void> }) {
  const [draft, setDraft] = useState(() => planFrom(detail.installments))
  const [initial] = useState(() => planKey(draft))
  const total = detail.contract.total_cents
  const plan = readPlan(draft, total)
  const belowPaid = total < detail.ledger.paid_cents
  return (
    <Dialog
      title={detail.ledger.paid_cents > 0 ? `Plan de pago (incluye los ${money(detail.ledger.paid_cents)} ya pagados)` : 'Plan de pago'} onCancel={onClose} dirty={planKey(draft) !== initial} closeLabel="Cancelar" big
      actions={
        <>
          <DialogCancel />
          <ActionButton
            disabled={plan.problem !== null || belowPaid} done="Guardado"
            onAction={async () => {
              await post(`/contracts/${encodeURIComponent(detail.contract.folio)}/plan`, { rows: plan.rows })
              await onSaved()
            }}
          >
            Guardar el plan
          </ActionButton>
        </>
      }
    >
      <PlanBuilder total={total} draft={draft} onChange={setDraft} />
      {belowPaid && <p className="state late">Ya pagó {money(detail.ledger.paid_cents)}: el total no puede quedar debajo de eso.</p>}
    </Dialog>
  )
}

/** Cualquier documento, con el nombre que haga falta y las fotos que lleve. */
function AddDocument({ contractId, onClose, onUploaded }: { contractId: number; onClose: () => void; onUploaded: () => Promise<void> }) {
  const [name, setName] = useState('')
  const [count, setCount] = useState(0)
  return (
    <Dialog
      title="Agregar documento" onCancel={onClose} dirty={count === 0 && name.trim() !== ''} closeLabel="Cerrar" narrow
      actions={count > 0 ? <button type="button" className="btn-main" onClick={onClose}>Terminar</button> : undefined}
    >
      <Field label="Nombre del documento (INE, guía de envío…)">
        {(id) => <input id={id} type="text" autoFocus maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />}
      </Field>
      {name.trim() !== '' && (
        <PhotoCapture
          key={count} kind="adjustments" name={name.trim()} contractId={contractId} hideIdleLabel
          label={count === 0 ? 'Agregar foto' : 'Agregar otra foto'}
          onUploaded={async () => { setCount((n) => n + 1); await onUploaded() }}
        />
      )}
      {count > 0 && <p className="state">{count === 1 ? '1 foto guardada.' : `${count} fotos guardadas.`}</p>}
    </Dialog>
  )
}

/**
 * Las tarjetas de documentos: mismo tamaño, tres renglones — estado, nombre,
 * fecha (o una nota en su lugar). «Pendiente» va en rojo y no repite el
 * nombre del documento una segunda vez (antes «Pendiente · Ajustes de
 * medidas» iba seguido de «Ajustes de medidas» otra vez, renglón por medio).
 */
function DocCard({ label, doc, kind, contractId, onUploaded, note, cancelled, onRemove, onPrint }: {
  label: string
  doc?: { id: string; created_at: string }
  kind?: PhotoKind
  contractId?: number
  onUploaded?: (fileId: string) => void | Promise<void>
  note?: string
  /** El comprobante de un abono que ya no cuenta. */
  cancelled?: boolean
  onRemove?: () => Promise<void>
  /** La hoja en blanco se imprime desde su propia tarjeta. */
  onPrint?: () => void
}) {
  return (
    <div className={`doc-card ${cancelled ? 'doc-card--void' : doc ? 'doc-card--done' : 'doc-card--pending'}${onPrint ? ' doc-card--print' : ''}`}>
      <span className="doc-card__status">{cancelled ? 'Cancelado' : doc ? 'Completado' : 'Pendiente'}</span>
      {doc
        ? <a className="doc-card__name" href={`/api/files/${doc.id}`} target="_blank" rel="noopener noreferrer">{label}</a>
        : <span className="doc-card__name">{label}</span>}
      {doc && <span className="doc-card__date">{note || dateMX(doc.created_at.slice(0, 10))}</span>}
      {!doc && kind && contractId !== undefined && onUploaded && (
        <PhotoCapture kind={kind} contractId={contractId} label="Tomar foto" onUploaded={onUploaded} hideIdleLabel />
      )}
      {doc && onRemove && (
        <ActionButton className="btn-link btn-link--small" confirm={`¿Quitar «${label}»? La foto se borra.`} onAction={onRemove}>Quitar</ActionButton>
      )}
      {onPrint && <IconButton kind="print" label={`Imprimir: ${label}`} onClick={onPrint} />}
    </div>
  )
}

// ─────────────────────────────────────── la clienta sin venta todavía ──
interface ClientDetailData {
  customer: { id: number; name: string; apellido: string; phone: string; wedding_date: string | null; status_id: number | null; created_at: string }
  statuses: ClientStatusOption[]
  session: {
    id: number; stage: string; opened_at: string; closed_at: string | null; closed_at_stage: string | null
    outcome: string | null; reason: string | null; note: string | null; contract_id: number | null
  } | null
  favorite_items: { id: number; code: string; name: string; kind: string; price_cents: number }[]
  contract: Detail | null
}

/**
 * La clienta que dio sus datos pero no compró — o cuya venta se canceló. No
 * hay folio que buscar, así que esta ficha se abre por su id de clienta, no
 * por contrato.
 */
function ClientDetail({ customerId, onBack }: { customerId: number; onBack: () => void }) {
  const navigate = useNavigate()
  const [data, setData] = useState<ClientDetailData | null>(null)
  const [error, setError] = useState<string | null>(null)

  const [editing, setEditing] = useState(false)

  const load = useCallback(async () => {
    try {
      setData((await get<ClientDetailData>(`/clients/${customerId}`)).data)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo cargar la ficha.')
    }
  }, [customerId])
  useEffect(() => { void load() }, [load])

  if (error) return <Screen title="Clientes" onBack={onBack} backLabel="Regresar a la búsqueda"><div className="wrap"><p className="err">{error}</p></div></Screen>
  if (!data) return <Screen title="Clientes" onBack={onBack} backLabel="Regresar a la búsqueda" center><span className="spinner" aria-hidden="true" /></Screen>

  const { customer, session, favorite_items: favorites } = data
  const bride = `${customer.name} ${customer.apellido}`.trim()
  // Todavía se puede retomar si la sesión sigue abierta: el tiempo aún no la
  // cerró sola y nadie la cerró con un motivo. Semanas después casi siempre ya
  // se cerró — eso es lo que docs/NEXT.md deja anotado para resolver de fondo.
  const resumable = session !== null && session.closed_at === null

  function resume() {
    if (!session) return
    localStorage.setItem(SESSION_KEY, String(session.id))
    navigate('/sesion')
  }

  const facts: [string, string][] = [
    ['Nombre', bride || 'Sin nombre'],
    ['Teléfono', customer.phone ? formatPhoneMX(customer.phone) : '—'],
    ['Fecha del evento', customer.wedding_date ? dateMX(customer.wedding_date) : '—'],
    ['Registrada', dateMX(localDate(customer.created_at))],
  ]

  return (
    <Screen title={bride || 'Sin nombre'} onBack={onBack} backLabel="Regresar a la búsqueda" onClose={() => navigate('/')} closeLabel="Ir al inicio">
      <div className="wrap">
        <DatosPanel
          rows={facts} customerId={customer.id} statusId={customer.status_id}
          statuses={data.statuses} onStatus={() => void load()} onEdit={() => setEditing(true)}
        />

        <div className="panel">
          <div className="inv-head" style={{ marginBottom: 'var(--space-6)' }}>
            <h3 style={{ margin: 0 }}>Lo que vio</h3>
            {resumable && <button type="button" className="btn-quiet" onClick={resume}>Continuar su sesión</button>}
          </div>
          {favorites.length === 0 && <p className="muted">No marcó ningún favorito.</p>}
          <div className="hist">
            {favorites.map((f) => (
              <div key={f.id}>
                <span>{f.name} <span className="muted mono">{f.code}</span></span>
                <span className="mono">{money(f.price_cents)}</span>
              </div>
            ))}
          </div>
        </div>

        {session && session.closed_at && (
          // Se muestra para cualquier cierre, no sólo los perdidos: un cierre
          // «se vendió» sin contrato todavía (por ejemplo, cerrado desde el
          // kiosco antes de elegir vestido) antes desaparecía sin dejar ni el
          // motivo ni el comentario que la vendedora sí alcanzó a escribir.
          <div className="panel">
            <h3 style={{ marginBottom: 'var(--space-6)' }}>
              {session.outcome === 'won' ? 'Cómo se vendió' : 'Por qué no se vendió'}
            </h3>
            <p style={{ fontSize: 'var(--text-lg)', margin: 0 }}>
              {session.outcome === 'won'
                ? (session.reason || 'Sin detalle registrado')
                : session.outcome === 'abandoned'
                  ? 'Sin actividad: se fue sin decir nada y la sesión se cerró sola.'
                  : (LOST_LABEL[session.reason ?? ''] ?? session.reason ?? 'Sin motivo registrado')}
            </p>
            {session.outcome !== 'won' && session.note && (
              <p className="muted" style={{ margin: 'var(--space-3) 0 0' }}>{session.note}</p>
            )}
            <p className="muted" style={{ margin: 'var(--space-6) 0 0', fontSize: 'var(--text-label)' }}>
              Llegó hasta «{STAGE_LABEL[session.closed_at_stage ?? ''] ?? session.closed_at_stage}» · cerrada el {dateTimeMX(session.closed_at)}
            </p>
          </div>
        )}

        <PointsPanel customerId={customerId} showFeed />
      </div>
      {editing && <EditCustomer customer={customer} onClose={() => setEditing(false)} onSaved={async () => { setEditing(false); await load() }} />}
    </Screen>
  )
}
