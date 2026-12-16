import { useEffect, useState } from 'react'
import { get, post } from '../lib/api'
import { dateTimeMX, money, parseMoney } from '../lib/format'
import { ActionButton } from '../components/ActionButton'
import { Dialog } from '../components/Dialog'
import { Field } from '../components/Field'

/**
 * Tres piezas de la ficha de la clienta que comparten la misma forma: un
 * [+/−], una cantidad y, en cuanto se escribe la cantidad, el «¿por qué?»
 * obligatorio. Todo lo que cambia dinero o puntos deja su comentario en un
 * historial que se ve ahí mismo.
 */

type Sign = 1 | -1

/** El par [+] [−] y el campo de la cantidad. */
function SignedAmount({ sign, onSign, value, onValue, label, placeholder, money: isMoney = true }: {
  sign: Sign; onSign: (s: Sign) => void
  value: string; onValue: (v: string) => void
  label: string; placeholder: string; money?: boolean
}) {
  return (
    <div className="signed">
      <div className="signed__toggle" role="group" aria-label="Sumar o restar">
        <button type="button" className="chip chip--sm" aria-pressed={sign === 1} onClick={() => onSign(1)}>+ Sumar</button>
        <button type="button" className="chip chip--sm" aria-pressed={sign === -1} onClick={() => onSign(-1)}>− Restar</button>
      </div>
      <Field label={label}>
        {(id) => (
          <input
            id={id} type="text" inputMode={isMoney ? 'decimal' : 'numeric'} className="money"
            value={value} onChange={(e) => onValue(e.target.value)} placeholder={placeholder} autoComplete="off"
          />
        )}
      </Field>
    </div>
  )
}

// ─────────────────────────────────────────── ajuste del valor del contrato ──
export interface Adjustment {
  id: number; delta_cents: number; reason: string; total_before_cents: number; total_after_cents: number
  created_at: string; by_name: string | null
}

/**
 * [+/−] y el monto. El motivo se pide en un diálogo al confirmar, que dice de
 * cuánto a cuánto cambia el total. Cada ajuste queda, con su motivo, en el
 * historial del pie de la ficha.
 */
export function ContractAdjust({ folio, total, paid, onDone }: {
  folio: string; total: number; paid: number; onDone: (message: string) => Promise<void>
}) {
  const [sign, setSign] = useState<Sign>(1)
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [asking, setAsking] = useState(false)
  const cents = parseMoney(amount) ?? 0
  const after = total + sign * cents
  const belowPaid = sign === -1 && after < paid

  function close() { setAsking(false); setReason('') }

  return (
    <div className="subpanel">
      <h4>Ajustar el valor del contrato</h4>
      <SignedAmount sign={sign} onSign={setSign} value={amount} onValue={setAmount} label="Monto del ajuste" placeholder="0.00" />
      {belowPaid && (
        <p className="state late">
          Ya pagó {money(paid)}: el total no puede quedar debajo de eso. Si hay que devolver dinero, primero se cancela el abono.
        </p>
      )}
      <div className="row">
        <button type="button" className="btn-quiet" disabled={cents <= 0 || belowPaid || after < 0} onClick={() => setAsking(true)}>
          {cents > 0 ? `${sign === 1 ? 'Sumar' : 'Restar'} ${money(cents)}` : 'Aplicar ajuste'}
        </button>
      </div>

      {asking && (
        <Dialog
          title="Cambiar el valor del contrato"
          onCancel={close}
          closeLabel="Cancelar"
          narrow
          actions={
            <>
              <button type="button" className="btn-quiet" onClick={close}>Cancelar</button>
              <ActionButton
                disabled={!reason.trim()}
                done="Ajuste aplicado"
                onAction={async () => {
                  await post(`/contracts/${encodeURIComponent(folio)}/adjust`, { delta_cents: sign * cents, reason: reason.trim() })
                  setAmount(''); setSign(1); close()
                  await onDone(`Valor ajustado: ${sign === 1 ? '+' : '−'}${money(cents)}. Nuevo total ${money(after)}.`)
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
                placeholder="Descuento autorizado por la dueña, cambio de modelo, cargo de ajuste extra…"
              />
            )}
          </Field>
        </Dialog>
      )}
    </div>
  )
}

// ─────────────────────────────────────────── comentarios e historial ──
export interface TimelineEntry { at: string; kind: string; text: string; by: string | null }


/**
 * El pie de la ficha: un renglón para escribir un comentario y guardarlo, y
 * debajo el historial completo de sólo lectura — la clienta registrada, el
 * contrato, las medidas, cada pago, los ajustes con su motivo, los accesorios,
 * los puntos y los comentarios—, lo más reciente arriba.
 */
export function ContractLog({ folio, timeline }: { folio: string; timeline: TimelineEntry[] }) {
  const [entries, setEntries] = useState(timeline)
  const [text, setText] = useState('')
  useEffect(() => { setEntries(timeline) }, [timeline])

  return (
    <div className="panel">
      <h3 className="panel__title">Comentarios e historial</h3>
      <div className="comment-row">
        <Field label="Nuevo comentario">
          {(id) => (
            <input id={id} type="text" value={text} onChange={(e) => setText(e.target.value)} maxLength={4000}
              placeholder="Prefiere WhatsApp por la tarde, quedó de traer los zapatos…" />
          )}
        </Field>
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

      <ol className="timeline">
        {entries.map((e, i) => (
          <li key={`${e.at}-${i}`} className={`timeline__item timeline__item--${e.kind}`}>
            <span className="timeline__meta">{dateTimeMX(e.at)}{e.by ? ` · ${e.by}` : ''}</span>
            <span className="timeline__text">{e.kind === 'comment' && <b>Comentario: </b>}{e.text}</span>
          </li>
        ))}
        {entries.length === 0 && <li className="muted">Sin movimientos todavía.</li>}
      </ol>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────── puntos ──
interface PointsEntry { id: number; points: number; kind: string; reason: string; created_at: string; folio: string | null; by_name: string | null }

const POINT_KIND: Record<string, string> = { manual: '', payment: 'Pago con puntos', payment_void: 'Pago cancelado, puntos devueltos' }

/** 1 punto = $1 MXN. Se suman y se restan a mano, siempre con su motivo. */
export function PointsPanel({ customerId, onChange }: { customerId: number; onChange?: (balance: number) => void }) {
  const [data, setData] = useState<{ balance: number; entries: PointsEntry[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [sign, setSign] = useState<Sign>(1)
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [toast, setToast] = useState<string | null>(null)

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
      <div className="inv-head">
        <h3 className="panel__title">Puntos</h3>
        <span className="points-balance"><b className="mono">{balance.toLocaleString('es-MX')}</b> puntos · {money(balance * 100)}</span>
      </div>
      <p className="hint">1 punto = $1. No vencen. Se pueden usar para pagar en «Nuevo pago».</p>
      {error && <p className="err">{error}</p>}

      <SignedAmount sign={sign} onSign={setSign} value={amount} onValue={setAmount} label="Puntos" placeholder="500" money={false} />
      {amount.trim() !== '' && points === 0 && <p className="err">Sólo números enteros.</p>}
      {points > 0 && (
        <>
          {tooMany && <p className="state late">Sólo tiene {balance} puntos: no se le pueden restar {points}.</p>}
          <Field label={sign === 1 ? '¿Por qué se suman? (obligatorio)' : '¿Por qué se restan? (obligatorio)'}>
            {(id) => <textarea id={id} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Recomendó a una amiga, cortesía por el retraso, corrección…" />}
          </Field>
          <ActionButton
            disabled={!reason.trim() || tooMany}
            done="Puntos guardados"
            onAction={async () => {
              const next = await post<{ balance: number; entries: PointsEntry[] }>(`/points/${customerId}`, { points: sign * points, reason: reason.trim() })
              setData(next); onChange?.(next.balance)
              setAmount(''); setReason(''); setSign(1)
              setToast(`${sign === 1 ? 'Se sumaron' : 'Se restaron'} ${points} puntos. Saldo: ${next.balance}.`)
              window.setTimeout(() => setToast(null), 4000)
            }}
          >
            {sign === 1 ? `Sumar ${points} puntos` : `Restar ${points} puntos`}
          </ActionButton>
        </>
      )}
      {toast && <p className="state">{toast}</p>}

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
    </div>
  )
}
