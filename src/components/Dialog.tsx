import { createContext, useContext, type ReactNode } from 'react'
import { useDiscard } from './Confirm'
import { IconButton } from './IconButton'

/**
 * Diálogo del prototipo: velo a pantalla completa con una hoja al centro.
 *
 * Lleva el mismo tratamiento de título que <Screen>: centrado, en la letra de
 * display, con la cruz arriba a la derecha y su hueco reservado a la izquierda
 * para que el título quede al centro de verdad. Un diálogo no tiene regreso:
 * se cierra con la cruz.
 *
 * Con `dirty`, cerrar pregunta antes de tirar los cambios. Su botón «Cancelar»
 * es <DialogCancel>, para que pregunte lo mismo que la cruz.
 */
const CloseContext = createContext<() => void>(() => undefined)

export function DialogCancel({ children = 'Cancelar' }: { children?: ReactNode }) {
  return <button type="button" className="btn-quiet" onClick={useContext(CloseContext)}>{children}</button>
}

export function Dialog({
  title, children, onCancel, dirty = false, closeLabel = 'Cerrar', actions, narrow, full, big,
}: {
  title: string
  children?: ReactNode
  onCancel: () => void
  /** Hay cambios sin guardar. */
  dirty?: boolean | (() => boolean)
  closeLabel?: string
  actions?: ReactNode
  narrow?: boolean
  full?: boolean
  big?: boolean
}) {
  const { leave, question } = useDiscard(() => (typeof dirty === 'function' ? dirty() : dirty))
  const close = () => leave(onCancel)
  return (
    <CloseContext value={close}>
    <div
      className={`veil${full ? ' full' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => { if (e.target === e.currentTarget) close() }}
    >
      <div className={`sheet${narrow ? ' sheet-narrow' : ''}`}>
        <div className="sheet-head">
          <div className="sheet-head__slot" />
          <h2>{title}</h2>
          <div className="sheet-head__slot sheet-head__slot--end">
            <IconButton kind="close" label={closeLabel} onClick={close} size={big ? 'lg' : 'md'} />
          </div>
        </div>
        {/*
          El cuerpo es lo único que se desliza. El botón principal se queda
          siempre a la vista, pegado al pie de la hoja — antes, en apaisado
          con poca altura, quedaba fuera del borde inferior sin forma de
          llegar a él.
        */}
        <div className="sheet-body">{children}</div>
        {actions && <div className="sheet-actions row">{actions}</div>}
      </div>
    </div>
    {question}
    </CloseContext>
  )
}
