import { useEffect, useState } from 'react'
import { get, post } from '../lib/api'
import { dateTimeMX, money, parseMoney } from '../lib/format'
import { ActionButton } from '../components/ActionButton'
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

export function ContractAdjust({ folio, total, paid, adjustments, onDone }: {
  folio: string; total: number; paid: number; adjustments: Adjustment[]; onDone: (message: string) => Promise<void>
}) {
  const [sign, setSign] = useState<Sign>(1)
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const cents = parseMoney(amount) ?? 0
  const after = total + sign * cents
  const belowPaid = sign === -1 && after < paid

  return (
    <div className="subpanel">
      <h4>Ajustar el valor del contrato</h4>
      <SignedAmount sign={sign} onSign={setSign} value={amount} onValue={setAmount} label="Monto del ajuste" placeholder="0.00" />
      {cents > 0 && (
        <>
          <p className={belowPaid ? 'state late' : 'muted'}>
            {belowPaid
              ? `Ya pagó ${money(paid)}: el total no puede quedar debajo de eso. Si hay que devolver dinero, primero se cancela el abono.`
              : `El total pasa de ${money(total)} a ${money(after)}. ${sign === 1 ? 'Se suma' : 'Se resta'} en las últimas parcialidades del plan.`}
          </p>
          <Field label="¿Por qué cambia el valor? (obligatorio)">
            {(id) => <textarea id={id} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Descuento autorizado por la dueña, cambio de modelo, cargo de ajuste extra…" />}
          </Field>
          <ActionButton
            disabled={!reason.trim() || belowPaid || after < 0}
            done="Ajuste aplicado"
            onAction={async () => {
              await post(`/contracts/${encodeURIComponent(folio)}/adjust`, { delta_cents: sign * cents, reason: reason.trim() })
              setAmount(''); setReason(''); setSign(1)
              await onDone(`Valor ajustado: ${sign === 1 ? '+' : '−'}${money(cents)}. Nuevo total ${money(after)}.`)
            }}
          >
            {sign === 1 ? `Sumar ${money(cents)}` : `Restar ${money(cents)}`}
          </ActionButton>
        </>
      )}

      {adjustments.length > 0 && (
        <div className="feed">
          {adjustments.map((a) => (
            <div key={a.id} className="feed__row">
              <span className={`feed__amount mono ${a.delta_cents > 0 ? 'is-plus' : 'is-minus'}`}>
                {a.delta_cents > 0 ? '+' : '−'}{money(Math.abs(a.delta_cents))}
              </span>
              <span className="feed__text">
                {a.reason}
                <span className="muted"> · {dateTimeMX(a.created_at)}{a.by_name ? ` · ${a.by_name}` : ''} · total {money(a.total_before_cents)} → {money(a.total_after_cents)}</span>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ───────────────────────────────────────────────── comentarios del contrato ──
export function ContractNotes({ folio, notes }: { folio: string; notes: string | null }) {
  const [text, setText] = useState(notes ?? '')
  const [saved, setSaved] = useState(notes ?? '')
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')

  // Si el contrato se recarga desde otro lado, se toma lo nuevo sólo si aquí
  // no hay cambios sin guardar.
  useEffect(() => {
    setSaved(notes ?? '')
    setText((current) => (current === saved ? notes ?? '' : current))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notes])

  async function save() {
    if (text === saved) return
    setState('saving')
    try {
      await post(`/contracts/${encodeURIComponent(folio)}/notes`, { notes: text })
      setSaved(text)
      setState('saved')
    } catch {
      setState('error')
    }
  }

  return (
    <div className="panel">
      <h3 className="panel__title">Comentarios</h3>
      <Field label="Notas libres del contrato">
        {(id) => (
          <textarea
            id={id} rows={4} value={text} onChange={(e) => { setText(e.target.value); setState('idle') }} onBlur={() => void save()}
            placeholder="Lo que hay que recordar de esta novia: arreglos acordados, cómo prefiere que la contacten, lo que prometimos…"
          />
        )}
      </Field>
      <p className={state === 'error' ? 'err' : 'hint'} role={state === 'error' ? 'alert' : undefined}>
        {state === 'saving' ? 'Guardando…'
          : state === 'saved' ? 'Guardado.'
          : state === 'error' ? 'No se pudo guardar. Revisa la conexión y vuelve a tocar fuera del cuadro.'
          : text !== saved ? 'Se guarda al tocar fuera del cuadro.' : 'Se guarda solo.'}
      </p>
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
