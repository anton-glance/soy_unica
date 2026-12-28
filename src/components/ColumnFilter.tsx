import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { PERIODS, todayLocal } from '../lib/period'
import { NO_DATES, customProblem, toggle, type DateFilter } from '../lib/clientFilter'
import { Field } from './Field'
import { DateInput } from './DateInput'

const WIDTH = 300

/**
 * El embudo de una columna: abre un cuadro con opciones para marcar varias.
 * Se dibuja en `body`, porque el encabezado es fijo y la tabla se desliza.
 */
export function ColumnFilter({ label, active, onClear, children }: {
  label: string; active: boolean; onClear: () => void; children: ReactNode
}) {
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [at, setAt] = useState<{ top: number; left: number } | null>(null)
  const open = at !== null

  useEffect(() => {
    if (!open) return
    panel.current?.focus()
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { setAt(null); button.current?.focus() } }
    const away = (e: PointerEvent) => {
      const t = e.target as Node
      if (!panel.current?.contains(t) && !button.current?.contains(t)) setAt(null)
    }
    const resize = () => setAt(null)
    window.addEventListener('keydown', key)
    window.addEventListener('pointerdown', away)
    window.addEventListener('resize', resize)
    return () => {
      window.removeEventListener('keydown', key)
      window.removeEventListener('pointerdown', away)
      window.removeEventListener('resize', resize)
    }
  }, [open])

  function press() {
    if (open) { setAt(null); return }
    const r = (button.current as HTMLButtonElement).getBoundingClientRect()
    const left = Math.max(12, Math.min(r.left - 12, document.documentElement.clientWidth - WIDTH - 12))
    setAt({ top: r.bottom + window.scrollY + 8, left: left + window.scrollX })
  }

  return (
    // Los toques de aquí no ordenan la columna.
    <span className="col-filter" onClick={(e) => e.stopPropagation()}>
      <button
        ref={button} type="button" className={`col-filter__btn${active ? ' is-active' : ''}`}
        aria-label={`Filtrar ${label}${active ? ' (filtro puesto)' : ''}`} aria-expanded={open} onClick={press}
      >
        <svg viewBox="0 0 24 24" fill={active ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 5h16l-6.2 7.6V19l-3.6-2v-4.4L4 5Z" />
        </svg>
      </button>
      {open && createPortal(
        <div ref={panel} className="col-filter__panel" role="dialog" aria-label={`Filtrar ${label}`} tabIndex={-1} style={{ ...at, width: WIDTH }}>
          {children}
          <div className="col-filter__foot">
            <button type="button" className="btn-link btn-link--small" disabled={!active} onClick={onClear}>Limpiar</button>
            <button type="button" className="btn-quiet" onClick={() => setAt(null)}>Listo</button>
          </div>
        </div>,
        document.body,
      )}
    </span>
  )
}

/** Una opción para marcar. */
export function FilterOption({ label, checked, onToggle, group }: {
  label: string; checked: boolean; onToggle: () => void
  /** Con grupo sólo se puede escoger una. */
  group?: string | undefined
}) {
  return (
    <label className="col-filter__opt">
      <input type={group ? 'radio' : 'checkbox'} name={group} checked={checked} onChange={onToggle} />
      <span>{label}</span>
    </label>
  )
}

/** El embudo de una columna de fecha: periodos y un rango a la medida, nunca futuro. */
export function DateColumnFilter({ label, value, single, onChange }: {
  label: string; value: DateFilter
  /** Un solo periodo a la vez. */
  single?: boolean
  onChange: (value: DateFilter) => void
}) {
  const today = todayLocal()
  const custom = value.keys.includes('custom')
  const problem = custom ? customProblem(value.from, value.to, today) : null
  return (
    <ColumnFilter label={label} active={value.keys.length > 0} onClear={() => onChange(NO_DATES)}>
      {PERIODS.map((p) => (
        <FilterOption
          key={p.key} label={p.label} group={single ? label : undefined} checked={value.keys.includes(p.key)}
          onToggle={() => onChange({ ...value, keys: single ? [p.key] : toggle(value.keys, p.key) })}
        />
      ))}
      {custom && (
        <div className="col-filter__dates">
          <Field label="Desde">{(id) => <DateInput id={id} max={value.to && value.to < today ? value.to : today} value={value.from} onChange={(e) => onChange({ ...value, from: e.target.value })} />}</Field>
          <Field label="Hasta">{(id) => <DateInput id={id} min={value.from || undefined} max={today} value={value.to} onChange={(e) => onChange({ ...value, to: e.target.value })} />}</Field>
          {problem && <p className={value.from && value.to ? 'err' : 'muted'} role="status">{problem}</p>}
        </div>
      )}
    </ColumnFilter>
  )
}
