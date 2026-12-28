import { useEffect, useMemo, useState } from 'react'
import { get, post } from '../lib/api'
import { dateMX, money, parseMoney } from '../lib/format'
import { ActionButton } from '../components/ActionButton'
import { Dialog } from '../components/Dialog'
import { Field } from '../components/Field'
import { GownArt } from '../components/GownArt'
import { PhotoSet, type Shot } from '../components/PhotoSet'

/**
 * Lo que la clienta se lleva o se le cobra: artículos del inventario, envío,
 * ajustes del vestido y cualquier otro concepto. Cada renglón se agrega, se
 * edita y se quita por separado, y siempre mueve el total. Lo usan la ficha de
 * la clienta y la sesión de venta.
 */
export interface ContractLine {
  id: number; item_id: number | null; description: string; price_cents: number
  line_kind: string; added_at: string | null; note: string | null; files: string[]
}

export type LineKind = 'item' | 'shipping' | 'alteration' | 'other'
const KINDS: [LineKind, string][] = [
  ['item', 'Artículo del inventario'], ['shipping', 'Envío'], ['alteration', 'Ajuste del vestido'], ['other', 'Otro concepto'],
]
const TITLE: Record<string, string> = { shipping: 'Envío', alteration: 'Ajuste del vestido', other: 'Otro concepto' }

export function ContractLines({ folio, lines, total, editable, draft = false, startWith = null, title = 'Lo que se llevó', onChange }: {
  folio: string
  lines: ContractLine[]
  total: number
  editable: boolean
  /** Todavía es un borrador de la ficha: hasta el vestido se puede quitar. */
  draft?: boolean
  /** Abre de una vez el alta de este concepto. */
  startWith?: LineKind | null
  title?: string
  /** Ya se guardó algo: hay que volver a cargar. */
  onChange: (message: string) => Promise<void>
}) {
  const [adding, setAdding] = useState<LineKind | 'ask' | null>(startWith)
  const [editing, setEditing] = useState<ContractLine | null>(null)
  const [removing, setRemoving] = useState<ContractLine | null>(null)
  const path = `/contracts/${encodeURIComponent(folio)}/lines`

  return (
    <>
      <div className="inv-head" style={{ marginBottom: 'var(--space-6)' }}>
        <h3 style={{ margin: 0 }}>{title}</h3>
        {editable && <button type="button" className="btn-quiet" onClick={() => setAdding('ask')}>Agregar</button>}
      </div>
      <div className="hist">
        {lines.map((line) => (
          <div key={line.id} className="line">
            <span className="line__what">
              {line.description}
              {line.added_at && <span className="muted"> · agregado {dateMX(line.added_at.slice(0, 10))}</span>}
              {line.note && <span className="line__note">{line.note}</span>}
              {line.files.length > 0 && (
                <span className="line__photos">
                  {line.files.map((f) => (
                    <a key={f} href={`/api/files/${f}`} target="_blank" rel="noopener noreferrer" aria-label="Ver la foto">
                      <img src={`/api/files/${f}`} alt="" />
                    </a>
                  ))}
                </span>
              )}
            </span>
            <span className="row row--tight">
              <span className="mono">{money(line.price_cents)}</span>
              {editable && <button type="button" className="btn-link btn-link--small" onClick={() => setEditing(line)}>Editar</button>}
              {editable && (draft || line.line_kind !== 'dress') && (
                <button type="button" className="btn-link btn-link--small" onClick={() => setRemoving(line)}>Quitar</button>
              )}
            </span>
          </div>
        ))}
        {lines.length === 0 && <p className="muted">Sin renglones registrados.</p>}
      </div>

      {adding && (
        <AddLine
          path={path} total={total} first={adding === 'ask' ? null : adding} onClose={() => setAdding(null)}
          onAdded={async (what) => { setAdding(null); await onChange(`${what} agregado. Se sumó al total.`) }}
        />
      )}

      {editing && (
        <LineForm
          title={TITLE[editing.line_kind] ?? editing.description}
          kind={editing.item_id === null ? (editing.line_kind as LineKind) : 'item'}
          line={editing} total={total} onClose={() => setEditing(null)}
          onSave={async (body) => {
            await post(`${path}/${editing.id}/edit`, body)
            setEditing(null)
            await onChange('Cambio guardado.')
          }}
        />
      )}

      {removing && (
        <Dialog
          title="Quitar del contrato"
          onCancel={() => setRemoving(null)}
          closeLabel="Cancelar"
          narrow
          actions={
            <>
              <button type="button" className="btn-quiet" onClick={() => setRemoving(null)}>Cancelar</button>
              <ActionButton
                done="Quitado"
                onAction={async () => {
                  await post(`${path}/${removing.id}/remove`)
                  setRemoving(null)
                  await onChange('Quitado. Se restó del total.')
                }}
              >
                Quitar
              </ActionButton>
            </>
          }
        >
          <p>
            ¿Quitar <b>{removing.description}</b>? El total pasa de <b className="mono">{money(total)}</b> a{' '}
            <b className="mono">{money(total - removing.price_cents)}</b>.
            {removing.item_id !== null && !draft && ' La cantidad del inventario no cambia: si la pieza regresó, súmala a mano en Inventario.'}
          </p>
        </Dialog>
      )}
    </>
  )
}

/** Escoger qué se agrega y llenar lo que ese concepto pide. */
function AddLine({ path, total, first, onClose, onAdded }: {
  path: string; total: number; first: LineKind | null; onClose: () => void; onAdded: (what: string) => Promise<void>
}) {
  const [kind, setKind] = useState<LineKind | null>(first)

  if (kind === 'item') {
    return <PickItem total={total} onClose={onClose} onPick={async (item, price) => {
      await post(path, { kind: 'item', item_id: item.id, price_cents: price })
      await onAdded(item.name)
    }} />
  }
  if (kind) {
    return (
      <LineForm
        title={TITLE[kind] as string} kind={kind} total={total} onClose={onClose}
        onSave={async (body) => { await post(path, { kind, ...body }); await onAdded(TITLE[kind] as string) }}
      />
    )
  }
  return (
    <Dialog title="¿Qué quieres agregar?" onCancel={onClose} closeLabel="Cerrar" narrow>
      <KindGrid onPick={setKind} />
    </Dialog>
  )
}

/** Los cuatro conceptos, en dos por dos. */
export function KindGrid({ onPick, disabled = false }: { onPick: (kind: LineKind) => void; disabled?: boolean }) {
  return (
    <div className="kind-grid">
      {KINDS.map(([value, label]) => (
        <button key={value} type="button" className="btn-main" disabled={disabled} onClick={() => onPick(value)}>{label}</button>
      ))}
    </div>
  )
}

interface LineBody { description?: string; price_cents: number; note: string; file_ids?: string[] }

function LineForm({ title, kind, line, total, onClose, onSave }: {
  title: string; kind: LineKind; line?: ContractLine; total: number
  onClose: () => void; onSave: (body: LineBody) => Promise<void>
}) {
  const [description, setDescription] = useState(line?.description ?? (kind === 'other' ? '' : TITLE[kind] ?? ''))
  const [price, setPrice] = useState(line ? String(line.price_cents / 100) : '')
  const [note, setNote] = useState(line?.note ?? '')
  const [photos, setPhotos] = useState<Shot[]>(() => (line?.files ?? []).map((id) => ({ file_id: id, url: `/api/files/${id}` })))
  const cents = parseMoney(price)
  const alteration = kind === 'alteration'

  const problem = kind === 'other' && !description.trim() ? 'Escribe qué se está cobrando.'
    : alteration && !note.trim() ? 'Escribe qué hay que ajustarle.'
    : cents === null ? 'Escribe el precio (0 si no se cobra).'
    : null

  return (
    <Dialog
      title={title} onCancel={onClose} closeLabel="Cancelar"
      actions={
        <>
          <button type="button" className="btn-quiet" onClick={onClose}>Cancelar</button>
          <ActionButton
            disabled={problem !== null} done="Guardado"
            onAction={() => onSave({
              ...(kind === 'item' ? {} : { description: description.trim() }),
              price_cents: cents ?? 0, note: note.trim(),
              ...(alteration ? { file_ids: photos.map((p) => p.file_id) } : {}),
            })}
          >
            {line ? 'Guardar' : 'Agregar'}
          </ActionButton>
        </>
      }
    >
      {kind === 'shipping' && (
        <div className="row row--gap-bottom" role="group" aria-label="Tipo de envío">
          {['Envío', 'Envío exprés'].map((v) => (
            <button key={v} type="button" className="chip chip--sm" aria-pressed={description === v} onClick={() => setDescription(v)}>
              {v === 'Envío' ? 'Normal' : 'Exprés'}
            </button>
          ))}
        </div>
      )}
      {kind === 'other' && (
        <Field label="Concepto">{(id) => <input id={id} type="text" autoFocus maxLength={200} value={description} onChange={(e) => setDescription(e.target.value)} />}</Field>
      )}
      {alteration && (
        <Field label="Qué hay que ajustarle">
          {(id) => <textarea id={id} autoFocus value={note} onChange={(e) => setNote(e.target.value)} />}
        </Field>
      )}
      <Field label={alteration ? 'Costo del trabajo' : 'Precio'}>
        {(id) => <input id={id} type="text" inputMode="decimal" className="money" autoComplete="off" value={price} onChange={(e) => setPrice(e.target.value)} />}
      </Field>
      {alteration
        ? (
          <div className="field">
            <label>Fotos</label>
            <PhotoSet plain kind="adjustments" photos={photos} primary={null} onChange={(next) => setPhotos(next)} />
          </div>
        )
        : <Field label="Nota (opcional)">{(id) => <textarea id={id} value={note} onChange={(e) => setNote(e.target.value)} />}</Field>}
      {problem
        ? <p className="muted">{problem}</p>
        : <p className="muted">El total queda en <b className="mono">{money(total - (line?.price_cents ?? 0) + (cents ?? 0))}</b>.</p>}
    </Dialog>
  )
}

interface PickableItem { id: number; code: string; name: string; kind: string; price_cents: number; quantity: number | null; photos: string[] }
const PICK_KINDS: [string, string][] = [
  ['', 'Todos'], ['dress', 'Vestidos'], ['mantilla', 'Mantillas'], ['tiara', 'Tiaras'], ['cinto', 'Cintos'], ['otros', 'Otros'],
]

/** Todo el inventario se puede agregar, vestidos incluidos: en cero, sin cantidad, sin precio o abierto en otra tableta. */
function PickItem({ total, onClose, onPick }: {
  total: number; onClose: () => void; onPick: (item: PickableItem, priceCents: number) => Promise<void>
}) {
  const [items, setItems] = useState<PickableItem[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [kind, setKind] = useState('')
  const [q, setQ] = useState('')
  const [chosen, setChosen] = useState<PickableItem | null>(null)
  const [price, setPrice] = useState('')

  useEffect(() => {
    void get<{ items: PickableItem[] }>('/items')
      .then(({ data }) => setItems(data.items))
      .catch((err: Error) => setError(err.message))
  }, [])

  const needle = q.trim().toLowerCase()
  const shown = useMemo(() => (items ?? []).filter((a) =>
    (!kind || a.kind === kind) &&
    (!needle || a.code.toLowerCase().includes(needle) || a.name.toLowerCase().includes(needle))), [items, kind, needle])
  const cents = chosen && chosen.price_cents > 0 ? chosen.price_cents : (parseMoney(price) ?? 0)

  return (
    <Dialog title="Artículo del inventario" onCancel={onClose} closeLabel="Cerrar" big>
      {error && <p className="err">{error}</p>}
      {items === null && !error && <span className="spinner" aria-hidden="true" />}
      {items !== null && (
        <>
          <div className="field">
            <label htmlFor="acc-q">Buscar</label>
            <input id="acc-q" type="text" value={q} onChange={(e) => setQ(e.target.value)} autoComplete="off" />
          </div>
          <div className="row row--gap-bottom">
            {PICK_KINDS.map(([value, label]) => (
              <button key={value} type="button" className="chip chip--sm" aria-pressed={kind === value} onClick={() => setKind(value)}>
                {`${label} (${value ? items.filter((a) => a.kind === value).length : items.length})`}
              </button>
            ))}
          </div>
          {shown.length === 0 && <p className="muted">Nada coincide con ese filtro.</p>}
        </>
      )}
      <div className="grid grid--tight">
        {shown.map((a) => (
          <div key={a.id} className="pick-card">
            {a.photos[0] ? <img src={`/api/files/${a.photos[0]}`} alt="" className="art" loading="lazy" /> : <GownArt seed={a.id} />}
            <span className="meta meta--stack">
              <span className="name">{a.name}</span>
              <span className="brand">{a.code}{a.quantity !== null && a.quantity <= 0 ? ' · sin existencias' : ''}</span>
              <span className="price">{a.price_cents > 0 ? money(a.price_cents) : 'Sin precio'}</span>
              <button type="button" className="btn-quiet" onClick={() => { setPrice(''); setChosen(a) }}>Agregar</button>
            </span>
          </div>
        ))}
      </div>

      {chosen && (
        <Dialog
          title="Agregar artículo"
          onCancel={() => setChosen(null)}
          closeLabel="Cancelar"
          narrow
          actions={
            <>
              <button type="button" className="btn-quiet" onClick={() => setChosen(null)}>Cancelar</button>
              <ActionButton done="Agregado" onAction={() => onPick(chosen, cents)}>Agregar</ActionButton>
            </>
          }
        >
          {chosen.price_cents <= 0 && (
            <Field label="Precio" hint="Este artículo no tiene precio en Inventario. Escríbelo aquí; vacío es $0.">
              {(id) => <input id={id} type="text" inputMode="decimal" className="money" autoFocus autoComplete="off" value={price} onChange={(e) => setPrice(e.target.value)} />}
            </Field>
          )}
          <p>
            ¿Agregar <b>{chosen.name} ({chosen.code})</b> por <b className="mono">{money(cents)}</b>? El total pasa
            de <b className="mono">{money(total)}</b> a <b className="mono">{money(total + cents)}</b>.
          </p>
        </Dialog>
      )}
    </Dialog>
  )
}
