import { useCallback, useEffect, useState } from 'react'
import { del, get, patch, post } from '../lib/api'
import { ActionButton } from '../components/ActionButton'
import { Dialog } from '../components/Dialog'
import { Field } from '../components/Field'

/**
 * El estado que la tienda le pone a mano a una clienta. Es sólo una etiqueta:
 * no cambia su contrato, sus pagos ni el inventario.
 */
export interface ClientStatusOption { id: number; name: string; clients: number }
export const MAX_STATUSES = 10

export function StatusSelect({ customerId, value, statuses, onChanged }: {
  customerId: number; value: number | null; statuses: ClientStatusOption[]; onChanged: () => void
}) {
  // Se ve el cambio al instante; si el servidor lo rechaza, se regresa.
  const [current, setCurrent] = useState(value)
  const [error, setError] = useState<string | null>(null)
  return (
    <>
      <select
        className={`status-select${current ? ' is-set' : ''}`}
        aria-label="Estado"
        value={current ?? ''}
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => {
          const next = Number(e.target.value) || null
          const before = current
          setCurrent(next)
          setError(null)
          post(`/clients/${customerId}/status`, { status_id: next })
            .then(onChanged)
            .catch((err: Error) => { setCurrent(before); setError(err.message) })
        }}
      >
        <option value="">Sin estado</option>
        {statuses.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select>
      {error && <span className="err" role="alert">{error}</span>}
    </>
  )
}

/** En Ajustes: la dueña agrega, renombra y quita estados. Hasta diez por sucursal. */
export function StatusSettings() {
  const [statuses, setStatuses] = useState<ClientStatusOption[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const load = useCallback(async () => {
    try {
      setStatuses((await get<{ statuses: ClientStatusOption[] }>('/clients/statuses')).data.statuses)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudieron cargar los estados.')
    }
  }, [])
  useEffect(() => { void load() }, [load])

  return (
    <div className="panel">
      <h3 style={{ marginBottom: 'var(--space-6)' }}>Estados de clientas</h3>
      <p className="lede">Son sólo etiquetas: no cambian contratos, pagos ni inventario. Hasta {MAX_STATUSES}.</p>
      {error && <p className="err">{error}</p>}
      {statuses?.map((s) => <StatusRow key={`${s.id}:${s.name}`} status={s} onChanged={load} />)}
      {statuses && (statuses.length >= MAX_STATUSES
        ? <p className="muted">Ya hay {MAX_STATUSES}, que es el máximo. Quita o renombra alguno.</p>
        : (
          <div className="status-row">
            <input type="text" maxLength={40} placeholder="Nuevo estado" aria-label="Nuevo estado" value={name} onChange={(e) => setName(e.target.value)} />
            <ActionButton disabled={!name.trim()} done="Agregado" onAction={async () => {
              await post('/clients/statuses', { name: name.trim() })
              setName('')
              await load()
            }}>Agregar</ActionButton>
          </div>
        ))}
    </div>
  )
}

function StatusRow({ status, onChanged }: { status: ClientStatusOption; onChanged: () => Promise<void> }) {
  const [name, setName] = useState(status.name)
  const dirty = name.trim() !== '' && name.trim() !== status.name
  return (
    <div className="status-row">
      <input type="text" maxLength={40} aria-label={`Nombre del estado ${status.name}`} value={name} onChange={(e) => setName(e.target.value)} />
      {dirty
        ? <ActionButton done="Guardado" onAction={async () => { await patch(`/clients/statuses/${status.id}`, { name: name.trim() }); await onChanged() }}>Guardar</ActionButton>
        : (
          <ActionButton
            className="btn-link btn-link--small" done="Quitado"
            {...(status.clients > 0 ? { confirm: `${status.clients} ${status.clients === 1 ? 'clienta tiene' : 'clientas tienen'} el estado «${status.name}» y se quedarán sin estado. ¿Quitarlo?` } : {})}
            onAction={async () => { await del(`/clients/statuses/${status.id}`); await onChanged() }}
          >
            Quitar
          </ActionButton>
        )}
    </div>
  )
}

export interface CustomerInfo { id: number; name: string; apellido: string; phone: string; wedding_date: string | null }

export interface CustomerForm { name: string; apellido: string; phone: string; wedding: string }

/** Los cuatro datos de una clienta, para darla de alta o corregirla. */
export function CustomerFields({ form, onChange, minWedding }: { form: CustomerForm; onChange: (form: CustomerForm) => void; minWedding?: string }) {
  const set = (key: keyof CustomerForm) => (e: React.ChangeEvent<HTMLInputElement>) => onChange({ ...form, [key]: e.target.value })
  return (
    <>
      <div className="two">
        <Field label="Nombre">{(id) => <input id={id} type="text" value={form.name} onChange={set('name')} />}</Field>
        <Field label="Apellido">{(id) => <input id={id} type="text" value={form.apellido} onChange={set('apellido')} />}</Field>
      </div>
      <div className="two">
        <Field label="Teléfono" hint="10 dígitos">{(id) => <input id={id} type="tel" value={form.phone} onChange={set('phone')} />}</Field>
        <Field label="Fecha de boda">{(id) => <input id={id} type="date" min={minWedding} value={form.wedding} onChange={set('wedding')} />}</Field>
      </div>
    </>
  )
}

/** Corregir los datos de la clienta. Queda en su historial. */
export function EditCustomer({ customer, onClose, onSaved }: { customer: CustomerInfo; onClose: () => void; onSaved: () => Promise<void> }) {
  const [form, setForm] = useState<CustomerForm>({ name: customer.name, apellido: customer.apellido, phone: customer.phone, wedding: customer.wedding_date ?? '' })
  return (
    <Dialog
      title="Datos de la clienta" onCancel={onClose} closeLabel="Cancelar"
      actions={
        <>
          <button type="button" className="btn-quiet" onClick={onClose}>Cancelar</button>
          <ActionButton disabled={!form.name.trim()} done="Guardado" onAction={async () => {
            await post(`/clients/${customer.id}/edit`, { name: form.name, apellido: form.apellido, phone: form.phone, wedding_date: form.wedding || null })
            await onSaved()
          }}>Guardar</ActionButton>
        </>
      }
    >
      <CustomerFields form={form} onChange={setForm} />
    </Dialog>
  )
}
