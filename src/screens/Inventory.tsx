import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ApiError, del, get, patch, post, put } from '../lib/api'
import { dateMX, money, parseMoney } from '../lib/format'
import { todayLocal } from '../lib/period'
import { NO_DATES, activeRanges, inRanges, localDate, toggle, type DateFilter } from '../lib/clientFilter'
import { ColumnFilter, DateColumnFilter, FilterOption } from '../components/ColumnFilter'
import { SortHeader } from '../components/SortHeader'
import { useSession } from '../lib/session'
import { RowDelete } from '../components/RowDelete'
import { useNavigate } from '../lib/router'
import { ActionButton } from '../components/ActionButton'
import { Field } from '../components/Field'
import { Screen } from '../components/Screen'
import { Dialog } from '../components/Dialog'
import { PhotoSet, type Shot } from '../components/PhotoSet'
import { PhotoGallery } from '../components/PhotoGallery'
import { ScrollTable } from '../components/ScrollTable'
import { DateInput } from '../components/DateInput'

type ItemKind = 'dress' | 'mantilla' | 'tiara' | 'cinto' | 'otros'

interface Item {
  id: number; code: string; name: string; brand: string | null; size: string | null
  cut: string | null; color: string | null; kind: ItemKind
  acquisition: 'unidad' | 'pedido'; condition: string; status: string
  cost_cents?: number; price_cents: number; quantity: number | null; location: string | null; notes: string | null
  intake_date: string | null; modified_at: string | null
  needs_review: number; review_fields: string | null; photos: string[]; available: boolean
}

/** What the record sheet calls each field the importer left empty. */
const FALTA: Record<string, string> = {
  price: 'precio', code: 'código', name: 'modelo', brand: 'marca', quantity: 'cantidad', photo: 'foto',
}

/** Vestido, o cuál de los cuatro tipos que no son vestido. */
const KIND_LABEL: Record<ItemKind, string> = {
  dress: 'Vestido', mantilla: 'Mantilla', tiara: 'Tiara', cinto: 'Cinto', otros: 'Otro',
}

/** El día de «Mod.» en el reloj de la tableta; sin registro de cambios, el de ingreso. */
const modifiedDay = (item: Item): string => localDate(item.modified_at ?? item.intake_date ?? '')

/** Lo que dice la columna Estado: en cero o menos es «No disponible», sea cual sea lo demás. */
const stateOf = (item: Item): string => (item.available ? item.status : 'unavailable')

function missingOf(item: Item): Set<string> {
  return new Set((item.review_fields ?? '').split(',').filter(Boolean))
}

/** These have a column of their own in the table, marked there instead. */
const HAS_COLUMN = new Set(['price', 'brand', 'quantity', 'photo'])

/** Etiqueta y color de cada estado, como en el prototipo. */
const ST: Record<string, [string, string]> = {
  available: ['Disponible', 'ok'], unavailable: ['No disponible', 'mute'],
  watching: ['Viendo ahora', 'warn'], retired: ['Retirado', 'mute'],
}

const KINDS = Object.keys(KIND_LABEL) as ItemKind[]

const COLS = [
  ['photo', 'Fotos'], ['code', 'Código'], ['name', 'Modelo'], ['kind', 'Tipo'], ['brand', 'Marca'],
  ['size', 'Talla'], ['price', 'Precio'], ['quantity', 'Cant.'], ['status', 'Estado'], ['modified', 'Mod.'],
] as const

export function Inventory() {
  const { me } = useSession()
  const navigate = useNavigate()
  const isOwner = me?.role === 'owner'
  const [q, setQ] = useState('')
  // Los embudos y los controles de arriba mueven lo mismo: nunca se contradicen.
  const [states, setStates] = useState<string[]>([])
  const [kinds, setKinds] = useState<ItemKind[]>([])
  const [dates, setDates] = useState<DateFilter>(NO_DATES)
  const [sort, setSort] = useState<string>('code')
  const [dir, setDir] = useState<'asc' | 'desc'>('asc')
  const [review, setReview] = useState(false)
  const [items, setItems] = useState<Item[]>([])
  const [stale, setStale] = useState(false)
  const [open, setOpen] = useState<Item | null>(null)
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)

  // Lo tecleado se espera 250 ms antes de consultar (antes cada tecla era una
  // consulta), y sólo la respuesta de la consulta más reciente se pinta: una
  // lenta que llega tarde ya no pisa los resultados nuevos.
  const [query, setQuery] = useState(q)
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(q), 250)
    return () => window.clearTimeout(timer)
  }, [q])
  const latest = useRef(0)

  const load = useCallback(async () => {
    const ticket = ++latest.current
    const params = new URLSearchParams({ q: query, sort, dir })
    try {
      const { data, stale: fromCache } = await get<{ items: Item[] }>(`/items?${params}`)
      if (ticket !== latest.current) return
      setItems(data.items)
      setStale(fromCache)
      setError(null)
    } catch (err) {
      if (ticket !== latest.current) return
      setError(err instanceof Error ? err.message : 'No se pudo cargar el inventario.')
    }
  }, [query, sort, dir])

  useEffect(() => { void load() }, [load])

  function say(message: string) {
    setToast(message)
    window.setTimeout(() => setToast(null), 4000)
  }

  const ranges = activeRanges(dates, todayLocal())
  // Los conteos de los botones respetan tipo y fecha, pero no el estado: dicen
  // cuántos habría al tocar cada uno.
  const base = items.filter((i) => (kinds.length === 0 || kinds.includes(i.kind)) && inRanges(modifiedDay(i), ranges))
  const shown = base.filter((i) => (states.length === 0 || states.includes(stateOf(i))) && (!review || i.needs_review === 1))
  const countOf = (state: string) => base.filter((i) => stateOf(i) === state).length
  const reviewCount = base.filter((i) => i.needs_review === 1).length
  const filtered = states.length > 0 || kinds.length > 0 || ranges.length > 0 || review
  const clear = () => { setStates([]); setKinds([]); setDates(NO_DATES); setReview(false) }
  const only = (state: string) => states.length === 1 && states[0] === state

  const filters: Partial<Record<string, ReactNode>> = {
    kind: (
      <ColumnFilter label="Tipo" active={kinds.length > 0} onClear={() => setKinds([])}>
        {KINDS.map((k) => <FilterOption key={k} label={KIND_LABEL[k]} checked={kinds.includes(k)} onToggle={() => setKinds(toggle(kinds, k))} />)}
      </ColumnFilter>
    ),
    status: (
      <ColumnFilter label="Estado" active={states.length > 0} onClear={() => setStates([])}>
        {Object.entries(ST).map(([key, [label]]) => <FilterOption key={key} label={label} checked={states.includes(key)} onToggle={() => setStates(toggle(states, key))} />)}
      </ColumnFilter>
    ),
    modified: <DateColumnFilter label="Mod." value={dates} onChange={setDates} />,
  }

  return (
    // El título vive en la barra de arriba y en ningún otro lado. «Agregar al
    // inventario» va en el hueco derecho de la barra: antes competía por
    // espacio con la búsqueda y el filtro de tipo en la misma fila.
    <Screen
      title="Inventario"
      onBack={() => navigate('/')}
      backLabel="Regresar al inicio"
      right={<button type="button" className="btn-main" onClick={() => setAdding(true)}>Agregar<span className="wide-only"> al inventario</span></button>}
    >
      <div className="wrap">
        {stale && <p className="pill pill--brass" style={{ marginBottom: 'var(--space-8)' }}>Sin conexión: esto es lo último que se alcanzó a guardar en la tableta.</p>}
        {error && <p className="err">{error}</p>}

        <div className="inv-bar">
          <div className="field" style={{ flex: 1, minWidth: 260 }}>
            <label htmlFor="iq">Buscar</label>
            <input id="iq" type="text" value={q} onChange={(e) => setQ(e.target.value)} autoComplete="off" />
          </div>
          <div className="field" style={{ minWidth: 180 }}>
            <label htmlFor="ikind">Tipo</label>
            <select id="ikind" value={kinds.length > 1 ? 'varios' : kinds[0] ?? ''} onChange={(e) => setKinds(e.target.value ? [e.target.value as ItemKind] : [])}>
              <option value="">Todos los tipos</option>
              {kinds.length > 1 && <option value="varios" disabled>Varios tipos</option>}
              <option value="dress">Vestidos</option>
              <option value="mantilla">Mantillas</option>
              <option value="tiara">Tiaras</option>
              <option value="cinto">Cintos</option>
              <option value="otros">Otros</option>
            </select>
          </div>
          <a className="btn-quiet" href="/api/items/export">Exportar CSV</a>
        </div>

        <div className="row" style={{ marginBottom: 'var(--space-9)' }}>
          {(reviewCount > 0 || review) && (
            <button type="button" className="chip chip--sm chip--danger" aria-pressed={review} onClick={() => setReview(!review)}>
              {`Por verificar (${reviewCount})`}
            </button>
          )}
          <button type="button" className="chip chip--sm" aria-pressed={states.length === 0 && !review} onClick={() => { setStates([]); setReview(false) }}>
            {`Todos (${base.length})`}
          </button>
          {['unavailable', 'available', 'watching', 'retired'].filter((st) => countOf(st) > 0 || only(st)).map((st) => (
            <button key={st} type="button" className="chip chip--sm" aria-pressed={only(st)} onClick={() => setStates(only(st) ? [] : [st])}>
              {`${ST[st]?.[0]} (${countOf(st)})`}
            </button>
          ))}
        </div>

        {review && (
          <p className="lede">
            Estos entraron del catálogo sin algún dato. Ábrelos y completa lo que traen marcado como «falta».
            Se pueden vender aunque les falte algo.
          </p>
        )}

        <p className="muted filter-note">
          {`${shown.length} de ${items.length} artículos`}
          {filtered && <button type="button" className="btn-link btn-link--small" onClick={clear}>Quitar filtros</button>}
        </p>

        <ScrollTable>
          <table className="tbl tbl--items">
            <thead>
              <tr>
                {(isOwner ? [...COLS, ['cost', 'Costo'] as const] : COLS).map(([key, label]) => (
                  <SortHeader key={key} label={label} filter={filters[key]} dir={sort === key ? dir : null} onSort={(next) => { setSort(key); setDir(next) }} />
                ))}
                {isOwner && <th aria-label="Eliminar" />}
              </tr>
            </thead>
            <tbody>
              {shown.map((item) => {
                const missing = missingOf(item)
                return (
                <tr key={item.id} className={(item.quantity ?? 0) < 0 ? 'is-negative' : undefined} onClick={() => setOpen(item)}>
                  <td style={{ textAlign: 'center' }}>
                    {item.photos[0]
                      ? <img src={`/api/files/${item.photos[0]}`} alt="" style={{ width: 32, height: 32, objectFit: 'cover', borderRadius: 'var(--radius-sm, 4px)' }} />
                      : <span aria-label="Sin foto" style={{ color: 'var(--clay)', fontSize: '20px', fontWeight: 'var(--weight-medium)' }}>✗</span>}
                  </td>
                  <td className="mono">{item.code}</td>
                  <td className="model">
                    {item.name}
                    {[...missing].some((f) => !HAS_COLUMN.has(f)) && (
                      <span className="falta" style={{ display: 'block' }}>
                        falta {[...missing].filter((f) => !HAS_COLUMN.has(f)).map((f) => FALTA[f] ?? f).join(', ')}
                      </span>
                    )}
                  </td>
                  <td>
                    <span className={`bdg ${item.kind === 'dress' ? 'ok' : 'clay'}`}>
                      {KIND_LABEL[item.kind]}
                    </span>
                  </td>
                  {/* Lo que no es obligatorio y está vacío no se pinta: ni guion ni «falta». */}
                  <td>{missing.has('brand') ? <span className="falta">falta</span> : (item.brand ?? '')}</td>
                  <td>{item.size ?? ''}</td>
                  <td className="mono">{missing.has('price') ? <span className="falta">falta</span> : money(item.price_cents)}</td>
                  <td className="mono">{missing.has('quantity') && item.quantity === null ? <span className="falta">falta</span> : (item.quantity ?? '')}</td>
                  <td>
                    <span className={`bdg ${ST[stateOf(item)]?.[1] ?? 'mute'}`}>{ST[stateOf(item)]?.[0] ?? item.status}</span>
                  </td>
                  <td className="mono">{modifiedDay(item) ? dateMX(modifiedDay(item)) : ''}</td>
                  {isOwner && (
                    <td className="mono">{item.cost_cents ? money(item.cost_cents) : ''}</td>
                  )}
                  {isOwner && <RowDelete path={`/items/${item.id}`} onDeleted={load} />}
                </tr>
                )
              })}
              {shown.length === 0 && (
                <tr>
                  <td colSpan={isOwner ? 12 : 10} style={{ padding: 40, textAlign: 'center', color: 'var(--ink-faint)' }}>
                    Nada coincide con esa búsqueda. Borra el filtro o agrega el artículo.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </ScrollTable>
      </div>

      {toast && <div className="toast">{toast}</div>}

      {open && (
        <RecordSheet
          item={open}
          isOwner={isOwner}
          onClose={() => setOpen(null)}
          onChanged={async (message) => { await load(); setOpen(null); say(message) }}
        />
      )}
      {adding && (
        <AddItem
          isOwner={isOwner}
          onClose={() => setAdding(false)}
          onAdded={async (name) => { await load(); setAdding(false); say(`${name} agregado al inventario.`) }}
        />
      )}
    </Screen>
  )
}

function RecordSheet({ item, isOwner, onClose, onChanged }: {
  item: Item; isOwner: boolean; onClose: () => void; onChanged: (message: string) => Promise<void>
}) {
  const missing = missingOf(item)

  // La dueña edita la ficha completa; la vendedora sólo la lee.
  const [form, setForm] = useState({
    code: item.code,
    name: item.name, brand: item.brand ?? '', size: item.size ?? '', cut: item.cut ?? '',
    color: item.color ?? '', notes: item.notes ?? '',
    kind: item.kind, price: String(item.price_cents / 100), cost: String((item.cost_cents ?? 0) / 100),
    quantity: item.quantity === null ? '' : String(item.quantity),
    intake_date: item.intake_date ?? '',
  })
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm({ ...form, [k]: e.target.value })
  const [confirming, setConfirming] = useState(false)
  // Lo que traía la ficha al abrirse: si algo cambió, la (X) guarda antes de cerrar.
  const [initialForm] = useState(form)
  // La dueña guarda toda la ficha; la vendedora sólo la cantidad.
  const dirty = isOwner
    ? JSON.stringify(form) !== JSON.stringify(initialForm)
    : form.quantity !== initialForm.quantity
  const [closeError, setCloseError] = useState<string | null>(null)
  // La cantidad es obligatoria y no puede quedar en negativo. Un negativo (se
  // vendió más de lo que había) además no deja cerrar la ficha: hay que decir
  // cuántos hay de verdad.
  const typed = form.quantity.trim() === '' ? null : Number(form.quantity)
  const negative = typed !== null && typed < 0
  const quantityProblem = negative
    ? 'La cantidad está en negativo: se vendió más de lo que había. Escribe cuántos hay de verdad (0 o más).'
    : typed === null || !Number.isInteger(typed) ? 'Pon la cantidad: es obligatoria.' : null

  // Guarda lo de la ficha que a cada quien le toca. Lo comparten «Guardar cambios» y la (X).
  async function save(): Promise<string> {
    if (quantityProblem) throw new ApiError(quantityProblem, 400, 'quantity')
    const newQuantity = typed as number
    if (isOwner) {
      await patch(`/items/${item.id}`, {
        code: form.code,
        name: form.name, brand: form.brand, size: form.size, cut: form.cut,
        color: form.color, notes: form.notes,
        kind: form.kind, intake_date: form.intake_date || undefined,
        price_cents: parseMoney(form.price) ?? 0,
        cost_cents: parseMoney(form.cost) ?? 0,
        quantity: newQuantity,
      })
    } else {
      await patch(`/items/${item.id}`, { quantity: newQuantity })
    }
    const label = newQuantity === 0 ? 'no disponible' : (ST[item.status]?.[0] ?? item.status).toLowerCase()
    return `${item.name} guardado como ${label}.`
  }

  // La (X) guarda lo que se cambió; si no se pudo guardar, la ficha se queda
  // abierta con el motivo en vez de tirar el cambio sin avisar.
  async function closeSheet() {
    if (negative) { setCloseError(quantityProblem); return }
    if (!dirty) { onClose(); return }
    try {
      await onChanged(await save())
    } catch (err) {
      setCloseError(err instanceof Error ? err.message : 'No se pudo guardar. Vuelve a intentar.')
    }
  }

  // Las fotos del artículo, si ya tiene. La dueña las cambia aquí mismo.
  const [photos, setPhotos] = useState<Shot[]>([])
  const [primary, setPrimary] = useState<string | null>(null)
  useEffect(() => {
    void (async () => {
      const { data } = await get<{ photos: { id: string; is_primary: number }[] }>(`/items/${item.id}`)
      setPhotos(data.photos.map((p) => ({ file_id: p.id, url: `/api/files/${p.id}` })))
      setPrimary(data.photos.find((p) => p.is_primary)?.id ?? data.photos[0]?.id ?? null)
    })()
  }, [item.id])

  return (
    <Dialog title={item.name} onCancel={() => void closeSheet()} closeLabel={dirty ? 'Guardar y cerrar la ficha' : 'Cerrar la ficha'} full big>
      <p className="muted" style={{ textAlign: 'center', margin: '0 0 var(--space-8)' }}>
        código {item.code} · {KIND_LABEL[item.kind].toLowerCase()} · {item.quantity === null ? 'falta cantidad' : `${item.quantity} en existencia`}
      </p>

      {item.needs_review === 1 && (
        <p className="pill pill--brass" style={{ display: 'block', textAlign: 'center', margin: '0 0 var(--space-10)' }}>
          Por verificar: falta {[...missing].map((f) => FALTA[f] ?? f).join(', ')}.
        </p>
      )}

      {closeError && <p className="err" role="alert" style={{ textAlign: 'center' }}>{closeError}</p>}

      {negative
        ? <p className="pill pill--clay" style={{ display: 'block', textAlign: 'center', margin: '0 0 var(--space-10)' }}>{quantityProblem}</p>
        : !item.available && (
          <p className="pill pill--brass" style={{ display: 'block', textAlign: 'center', margin: '0 0 var(--space-10)' }}>
            No quedan existencias. Se puede vender de todos modos: la cantidad queda en negativo hasta que la corrijas.
          </p>
        )}

      <div className="inv-grid">
          <div>
            <PhotoGallery
              photos={primary ? [primary, ...photos.map((p) => p.file_id).filter((id) => id !== primary)] : photos.map((p) => p.file_id)}
              itemId={item.id}
              alt={item.name}
            />
            {isOwner ? (
              <div style={{ marginTop: 'var(--space-8)' }}>
                <label>Fotos</label>
                <PhotoSet
                  photos={photos}
                  primary={primary}
                  onChange={async (next, mark) => {
                    setPhotos(next); setPrimary(mark)
                    await put(`/items/${item.id}/photos`, {
                      photos: next.map((p) => ({ file_id: p.file_id, is_primary: p.file_id === mark })),
                    })
                  }}
                />
              </div>
            ) : (
              <p className="muted" style={{ fontSize: 'var(--text-label)', margin: 'var(--space-6) 0 0' }}>
                Así la reconoce en el rack.
              </p>
            )}
          </div>
          <div>
            {isOwner ? (
              <>
                <div className="f3">
                  <Field label="Código" marked={missing.has('code')} hint={missing.has('code') ? 'El catálogo no traía código. Pon el tuyo: p139, A12, s14.' : undefined}>
                    {(id) => <input id={id} type="text" value={form.code} onChange={set('code')} />}
                  </Field>
                  <Field label="Modelo" marked={missing.has('name')}>{(id) => <input id={id} type="text" value={form.name} onChange={set('name')} />}</Field>
                  <Field label="Marca" marked={missing.has('brand')}>{(id) => <input id={id} type="text" value={form.brand} onChange={set('brand')} />}</Field>
                </div>
                <div className="f3">
                  <Field label="Talla">{(id) => <input id={id} type="text" value={form.size} onChange={set('size')} />}</Field>
                  <Field label="Corte">{(id) => <input id={id} type="text" value={form.cut} onChange={set('cut')} />}</Field>
                  <Field label="Color">{(id) => <input id={id} type="text" value={form.color} onChange={set('color')} />}</Field>
                </div>
                <div className="f3">
                  <Field label="Precio de venta" marked={missing.has('price')}>{(id) => <input id={id} type="text" inputMode="decimal" value={form.price} onChange={set('price')} />}</Field>
                  <Field label="Costo">{(id) => <input id={id} type="text" inputMode="decimal" value={form.cost} onChange={set('cost')} />}</Field>
                  <Field label="Cantidad" marked={missing.has('quantity')} invalid={negative} hint="Obligatoria. Cada venta firmada descuenta uno; lo demás se cambia aquí, a mano.">
                    {(id) => <input id={id} type="number" inputMode="numeric" min={0} step={1} value={form.quantity} onChange={set('quantity')} />}
                  </Field>
                </div>
                <div className="f3">
                  <Field label="Tipo">{(id) => (
                    <select id={id} value={form.kind} onChange={set('kind')}>
                      {(Object.keys(KIND_LABEL) as ItemKind[]).map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
                    </select>
                  )}</Field>
                  <Field label="Fecha de ingreso">{(id) => <DateInput id={id} value={form.intake_date} onChange={set('intake_date')} />}</Field>
                </div>
                <Field label="Notas">
                  {(id) => <textarea id={id} value={form.notes} onChange={set('notes')} />}
                </Field>
              </>
            ) : (
              <div className="f3">
                <Info label="Estado" value={!item.available ? 'No disponible' : (ST[item.status]?.[0] ?? item.status)} />
                <Info label="Marca" value={item.brand ?? '—'} />
                <Info label="Corte" value={item.cut ?? '—'} />
                <Info label="Talla" value={item.size ?? '—'} />
                <Info label="Color" value={item.color ?? '—'} />
                <Info label="Tipo" value={KIND_LABEL[item.kind]} />
                <Info label="Precio de venta" value={missing.has('price') ? 'falta' : money(item.price_cents)} />
                <Field label="Cantidad" marked={missing.has('quantity')} invalid={negative} hint="Es lo único que puedes cambiar de un artículo ya guardado.">
                  {(id) => <input id={id} type="number" inputMode="numeric" min={0} step={1} value={form.quantity} onChange={set('quantity')} />}
                </Field>
                <Info label="Fecha de ingreso" value={dateMX(item.intake_date)} />
              </div>
            )}

            {!isOwner && item.notes && <p className="lede">{item.notes}</p>}

            {isOwner ? (
              <div className="row" style={{ marginTop: 'var(--space-11)' }}>
                <ActionButton
                  done="Guardado"
                  onAction={async () => { await onChanged(await save()) }}
                >
                  Guardar cambios
                </ActionButton>
                {/*
                  Se toca dos veces para confirmar. El primer toque NO es una
                  acción terminada —antes pasaba por el botón de acciones y
                  mostraba «Listo», como si ya se hubiera borrado—: sólo
                  cambia el botón; el borrado va en el segundo.
                */}
                {confirming ? (
                  <ActionButton
                    className="danger"
                    done="Eliminado"
                    onAction={async () => {
                      await del(`/items/${item.id}`)
                      await onChanged(`${item.name} eliminado. Queda registrado quién lo borró y cuándo.`)
                    }}
                  >
                    Sí, eliminar del inventario
                  </ActionButton>
                ) : (
                  <button type="button" className="danger" onClick={() => setConfirming(true)}>
                    Eliminar del inventario
                  </button>
                )}
                {confirming && (
                  <button type="button" className="btn-quiet" onClick={() => setConfirming(false)}>
                    No eliminar
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="row" style={{ marginTop: 'var(--space-9)' }}>
                  <ActionButton done="Guardado" disabled={!dirty && !negative} onAction={async () => { await onChanged(await save()) }}>
                    Guardar cantidad
                  </ActionButton>
                </div>
                <p className="muted" style={{ fontSize: 'var(--text-label)', marginTop: 'var(--space-6)' }}>
                  Solo la dueña puede editar el resto de la ficha o eliminar el artículo.
                </p>
              </>
            )}
        </div>
      </div>
    </Dialog>
  )
}

/** Renglón de sólo lectura, para la vendedora. */
function Info({ label, value }: { label: string; value: string }) {
  return (
    <div className="field">
      <label>{label}</label>
      <p style={{ fontSize: 'var(--text-lg)' }}>{value}</p>
    </div>
  )
}

function AddItem({ isOwner, onClose, onAdded }: { isOwner: boolean; onClose: () => void; onAdded: (name: string) => Promise<void> }) {
  const [form, setForm] = useState({
    code: '', name: '', brand: '', size: '', cut: '', color: '', notes: '',
    kind: 'dress', price: '', cost: '', quantity: '1',
  })
  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }))
  const [photos, setPhotos] = useState<Shot[]>([])
  const [primary, setPrimary] = useState<string | null>(null)
  // Se enciende en el primer intento de guardar con algo obligatorio vacío;
  // antes de tocar «Agregar» nada se ve en rojo todavía.
  const [attempted, setAttempted] = useState(false)

  const missingName = attempted && !form.name.trim()
  const missingCode = attempted && !form.code.trim()
  // La marca sólo es obligatoria en un vestido.
  const missingBrand = attempted && form.kind === 'dress' && !form.brand.trim()
  const missingPrice = attempted && (parseMoney(form.price) ?? 0) <= 0
  const missingQuantity = attempted && form.quantity.trim() === ''
  const missingPhoto = attempted && photos.length === 0

  return (
    <Dialog title="Nuevo artículo" onCancel={onClose} closeLabel="Cerrar sin guardar" full big>
      <div className="f3">
        <Field label="Modelo" invalid={missingName}>{(id) => <input id={id} type="text" value={form.name} onChange={set('name')} />}</Field>
        <Field label="Marca" invalid={missingBrand}>{(id) => <input id={id} type="text" value={form.brand} onChange={set('brand')} />}</Field>
        <Field label="Tipo">{(id) => (
          <select id={id} value={form.kind} onChange={set('kind')}>
            <option value="dress">Vestido</option>
            <option value="mantilla">Mantilla</option>
            <option value="tiara">Tiara</option>
            <option value="cinto">Cinto</option>
            <option value="otros">Otro</option>
          </select>
        )}</Field>
      </div>
      <div className="f3">
        <Field label="Talla">{(id) => <input id={id} type="text" value={form.size} onChange={set('size')} />}</Field>
        <Field label="Corte">{(id) => <input id={id} type="text" value={form.cut} onChange={set('cut')} />}</Field>
        <Field label="Color">{(id) => <input id={id} type="text" value={form.color} onChange={set('color')} />}</Field>
      </div>
      <div className="f3">
        <Field label="Código" hint="Tu nomenclatura: p139, s14, A12, mantilla 039" invalid={missingCode}>
          {(id) => <input id={id} type="text" value={form.code} onChange={set('code')} />}
        </Field>
        <Field label="Precio de venta" invalid={missingPrice}>{(id) => <input id={id} type="text" inputMode="decimal" value={form.price} onChange={set('price')} />}</Field>
        {isOwner
          ? <Field label="Costo">{(id) => <input id={id} type="text" inputMode="decimal" value={form.cost} onChange={set('cost')} />}</Field>
          : <Field label="Costo">{(id) => <input id={id} type="text" value="Solo la dueña" disabled style={{ opacity: .5 }} />}</Field>}
      </div>
      <div className="f3">
        <Field label="Cantidad" hint="Cuántos entran al inventario ahora mismo" invalid={missingQuantity}>
          {(id) => <input id={id} type="number" inputMode="numeric" min={0} step={1} value={form.quantity} onChange={set('quantity')} />}
        </Field>
      </div>

      {/*
        Las fotos: hasta cinco, una principal. Se comprimen en la tableta con el
        mismo camino que las demás fotos del sistema y se amarran al artículo
        en cuanto queda dado de alta. Sin foto no se guarda: es lo único que la
        novia ve en el kiosco.
      */}
      <div className={`field${missingPhoto ? ' field--invalid' : ''}`}>
        <label>Fotos <span className="muted">· la principal es la que se ve en el kiosco</span>{missingPhoto && <span className="falta falta--invalid">obligatorio</span>}</label>
        <PhotoSet photos={photos} primary={primary} onChange={(next, mark) => { setPhotos(next); setPrimary(mark) }} />
      </div>

      <Field label="Notas">{(id) => <textarea id={id} value={form.notes} onChange={set('notes')} />}</Field>

      <div className="row" style={{ marginTop: 'var(--space-2)' }}>
        <ActionButton
          onAction={async () => {
            if (!form.name.trim() || !form.code.trim() || (form.kind === 'dress' && !form.brand.trim()) || (parseMoney(form.price) ?? 0) <= 0 || form.quantity.trim() === '' || photos.length === 0) {
              setAttempted(true)
              throw new ApiError('Completa lo marcado en rojo antes de guardar.', 400, 'incomplete')
            }
            const { id } = await post<{ id: number }>('/items', {
              ...form,
              // Aquí ya no se preguntan: lo que entra por este formulario
              // es nuevo y se cuenta por cantidad (campo `acquisition`
              // interno, no visible), y dónde vive es cosa de la dueña, no
              // un campo que llenar cada vez.
              acquisition: 'unidad', condition: 'nuevo',
              price_cents: parseMoney(form.price) ?? 0,
              cost_cents: isOwner ? (parseMoney(form.cost) ?? 0) : undefined,
            })
            await put(`/items/${id}/photos`, {
              photos: photos.map((p) => ({ file_id: p.file_id, is_primary: p.file_id === primary })),
            })
            await onAdded(form.name)
          }}
        >
          Agregar al inventario
        </ActionButton>
      </div>
    </Dialog>
  )
}
