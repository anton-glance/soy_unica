import { useEffect, useState, type ReactNode } from 'react'
import { get, post } from '../lib/api'
import { dateTimeMX, money, parseMoney } from '../lib/format'
import { ActionButton } from '../components/ActionButton'
import { useDiscard } from '../components/Confirm'
import { Dialog, DialogCancel } from '../components/Dialog'
import { Field } from '../components/Field'
import { useUnsaved } from '../lib/unsaved'

/**
 * Piezas de la ficha de la clienta: el total con su «Ajustar», los puntos y el
 * pie de comentarios e historial. Todo lo que cambia dinero o puntos pide su
 * motivo y queda en el historial.
 */

type Sign = 1 | -1

/** [+ Sumar] [− Restar] y la cantidad, en un renglón. */
function SignedAmount({ sign, onSign, value, onValue, label, money: isMoney = true, children }: {
  sign: Sign; onSign: (s: Sign) => void
  value: string; onValue: (v: string) => void
  label: string; money?: boolean
  children?: ReactNode
}) {
  return (
    <div className="signed">
      <div className="signed__toggle" role="group" aria-label="Sumar o restar">
        <button type="button" className="chip chip--sm" aria-pressed={sign === 1} onClick={() => onSign(1)}>+ Sumar</button>
        <button type="button" className="chip chip--sm" aria-pressed={sign === -1} onClick={() => onSign(-1)}>− Restar</button>
      </div>
      <input
        type="text" inputMode={isMoney ? 'decimal' : 'numeric'} className="money signed__input" aria-label={label}
        value={value} onChange={(e) => onValue(e.target.value)} autoComplete="off"
      />
      {children}
    </div>
  )
}

// ─────────────────────────────────────────── total y ajuste de valor ──
export interface Adjustment {
  id: number; delta_cents: number; reason: string; total_before_cents: number; total_after_cents: number
  created_at: string; by_name: string | null
}

/**
 * «Total: $X» con «Ajustar» a la derecha. «Ajustar» abre un solo renglón —
 * [+/−], monto y «Aplicar»—; «Aplicar» pide el motivo en un diálogo que dice
 * de cuánto a cuánto cambia. Al terminar, el renglón se vuelve a cerrar.
 */
export function ContractTotal({ folio, total, paid, canAdjust, onDone }: {
  folio: string; total: number; paid: number; canAdjust: boolean; onDone: (message: string) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [sign, setSign] = useState<Sign>(1)
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [asking, setAsking] = useState(false)
  const cents = parseMoney(amount) ?? 0
  const after = total + sign * cents
  const belowPaid = sign === -1 && after < paid

  const typing = open && amount.trim() !== ''
  useUnsaved(typing)
  const { leave, question } = useDiscard(() => typing)

  function reset() { setOpen(false); setAsking(false); setAmount(''); setReason(''); setSign(1) }

  return (
    <>
      <div className="total-line">
        <p className="big-figure">Total: <span className="mono">{money(total)}</span></p>
        {canAdjust && (
          <button type="button" className="btn-link" onClick={() => (open ? leave(reset) : setOpen(true))}>
            {open ? 'Cancelar' : 'Ajustar'}
          </button>
        )}
      </div>

      {open && (
        <>
          <SignedAmount sign={sign} onSign={setSign} value={amount} onValue={setAmount} label="Monto del ajuste">
            <button type="button" className="btn-main" disabled={cents <= 0 || belowPaid || after < 0} onClick={() => setAsking(true)}>
              Aplicar
            </button>
          </SignedAmount>
          {belowPaid && <p className="state late">Ya pagó {money(paid)}: el total no puede quedar debajo de eso.</p>}
        </>
      )}

      {asking && (
        <Dialog
          title="Cambiar el valor del contrato"
          onCancel={reset}
          dirty
          closeLabel="Cancelar"
          narrow
          actions={
            <>
              <DialogCancel />
              <ActionButton
                disabled={!reason.trim()}
                done="Ajuste aplicado"
                onAction={async () => {
                  await post(`/contracts/${encodeURIComponent(folio)}/adjust`, { delta_cents: sign * cents, reason: reason.trim() })
                  const message = `Valor ajustado: ${sign === 1 ? '+' : '−'}${money(cents)}. Nuevo total ${money(after)}.`
                  reset()
                  await onDone(message)
                }}
              >
                Continuar
              </ActionButton>
            </>
          }
        >
          <p>El valor del contrato cambiará de <b className="mono">{money(total)}</b> a <b className="mono">{money(after)}</b>. Escribe por qué.</p>
          <Field label="Motivo (obligatorio)">
            {(id) => (
              <textarea
                id={id} autoFocus value={reason} onChange={(e) => setReason(e.target.value)}
               
              />
            )}
          </Field>
        </Dialog>
      )}
      {question}
    </>
  )
}

// ─────────────────────────────────────────── comentarios e historial ──
export interface TimelineEntry { at: string; kind: string; text: string; by: string | null }

/**
 * El pie de la ficha: un comentario nuevo y, debajo, el historial completo de
 * sólo lectura —clienta, contrato, medidas, pagos, ajustes con su motivo,
 * accesorios, puntos y comentarios—, lo más reciente arriba. Un renglón por
 * hecho: fecha, quién y qué; sólo el «qué» se parte en varias líneas.
 */
export function ContractLog({ folio, timeline }: { folio: string; timeline: TimelineEntry[] }) {
  const [entries, setEntries] = useState(timeline)
  const [text, setText] = useState('')
  useUnsaved(text.trim() !== '')
  useEffect(() => { setEntries(timeline) }, [timeline])

  return (
    <div className="panel">
      <h3 className="panel__title">Comentarios e historial</h3>
      <div className="comment-row">
        <input
          type="text" aria-label="Nuevo comentario" value={text} onChange={(e) => setText(e.target.value)} maxLength={4000}
          placeholder="Escribe un comentario aquí…"
        />
        <ActionButton
          disabled={!text.trim()}
          done="Guardado"
          onAction={async () => {
            const res = await post<{ timeline: TimelineEntry[] }>(`/contracts/${encodeURIComponent(folio)}/comments`, { body: text.trim() })
            setEntries(res.timeline)
            setText('')
          }}
        >
          Guardar
        </ActionButton>
      </div>

      <div className="timeline" role="table" aria-label="Historial">
        {entries.map((e, i) => (
          <div key={`${e.at}-${i}`} role="row" className={`timeline__row timeline__row--${e.kind}`}>
            <span role="cell" className="timeline__when">{dateTimeMX(e.at)}</span>
            <span role="cell" className="timeline__who">{e.by ?? ''}</span>
            <span role="cell" className="timeline__text">{e.kind === 'comment' && <b>Comentario: </b>}{e.text}</span>
          </div>
        ))}
        {entries.length === 0 && <p className="muted">Sin movimientos todavía.</p>}
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────── puntos ──
interface PointsEntry { id: number; points: number; kind: string; reason: string; created_at: string; folio: string | null; by_name: string | null }

const POINT_KIND: Record<string, string> = { manual: '', payment: 'Pago con puntos', payment_void: 'Pago cancelado, puntos devueltos' }

/**
 * 1 punto = $1 MXN. Se suman y se restan a mano, siempre con su motivo. En la
 * ficha de un contrato sus movimientos van en el historial general
 * (`showFeed` apagado); en la ficha de una clienta sin contrato se listan aquí.
 */
export function PointsPanel({ customerId, onChange, onSaved, showFeed = false }: {
  customerId: number; onChange?: (balance: number) => void; onSaved?: () => Promise<void>; showFeed?: boolean
}) {
  const [data, setData] = useState<{ balance: number; entries: PointsEntry[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [sign, setSign] = useState<Sign>(1)
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [toast, setToast] = useState<string | null>(null)
  useUnsaved(amount.trim() !== '')

  useEffect(() => {
    void get<{ balance: number; entries: PointsEntry[] }>(`/points/${customerId}`)
      .then(({ data: d }) => { setData(d); onChange?.(d.balance) })
      .catch((err: Error) => setError(err.message))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customerId])

  const points = /^\d+$/.test(amount.trim()) ? Number(amount.trim()) : 0
  const balance = data?.balance ?? 0
  const tooMany = sign === -1 && points > balance

  return (
    <div className="panel">
      <div className="panel-head">
        <h3>Puntos</h3>
        <span className="points-balance"><b className="mono">{balance.toLocaleString('es-MX')}</b> puntos = {money(balance * 100)}</span>
      </div>
      {error && <p className="err">{error}</p>}

      <SignedAmount sign={sign} onSign={setSign} value={amount} onValue={setAmount} label="Puntos" money={false} />
      {points > 0 && (
        <>
          {tooMany && <p className="state late">Sólo tiene {balance} puntos: no se le pueden restar {points}.</p>}
          <Field label={sign === 1 ? '¿Por qué se suman? (obligatorio)' : '¿Por qué se restan? (obligatorio)'}>
            {(id) => <input id={id} type="text" value={reason} onChange={(e) => setReason(e.target.value)} />}
          </Field>
          <div className="panel-actions">
            <ActionButton
              disabled={!reason.trim() || tooMany}
              done="Puntos guardados"
              onAction={async () => {
                const next = await post<{ balance: number; entries: PointsEntry[] }>(`/points/${customerId}`, { points: sign * points, reason: reason.trim() })
                setData(next); onChange?.(next.balance)
                setAmount(''); setReason(''); setSign(1)
                // El movimiento va al historial de la ficha: se recarga.
                await onSaved?.()
                setToast(`${sign === 1 ? 'Se sumaron' : 'Se restaron'} ${points} puntos. Saldo: ${next.balance}.`)
                window.setTimeout(() => setToast(null), 4000)
              }}
            >
              {sign === 1 ? `Sumar ${points} puntos` : `Restar ${points} puntos`}
            </ActionButton>
          </div>
        </>
      )}
      {toast && <p className="state">{toast}</p>}

      {showFeed && (
        <div className="feed">
          {data && data.entries.length === 0 && <p className="muted">Todavía no tiene movimientos de puntos.</p>}
          {data?.entries.map((e) => (
            <div key={e.id} className="feed__row">
              <span className={`feed__amount mono ${e.points > 0 ? 'is-plus' : 'is-minus'}`}>{e.points > 0 ? '+' : '−'}{Math.abs(e.points).toLocaleString('es-MX')}</span>
              <span className="feed__text">
                {POINT_KIND[e.kind] ? <b>{POINT_KIND[e.kind]}: </b> : null}{e.reason}
                <span className="muted"> · {dateTimeMX(e.created_at)}{e.by_name ? ` · ${e.by_name}` : ''}</span>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
