import { useId, type ReactNode } from 'react'

export function Field({ label, error, marked, invalid, children }: {
  /** Lo que haga falta aclarar va aquí mismo, entre paréntesis: no hay notas al pie. */
  label: string; error?: string
  /** Marks a field the importer could not fill: the record sheet shows which ones she still owes. */
  marked?: boolean
  /** Faltó al intentar guardar — distinto de `marked`: esto bloquea, no es sólo un pendiente. */
  invalid?: boolean
  children: (id: string) => ReactNode
}) {
  const id = useId()
  return (
    <div className={`field${marked ? ' field--falta' : ''}${invalid ? ' field--invalid' : ''}`}>
      <label htmlFor={id}>{label}{marked && <span className="falta">falta</span>}{invalid && <span className="falta falta--invalid">obligatorio</span>}</label>
      {children(id)}
      {error && <p className="err" role="alert">{error}</p>}
    </div>
  )
}
