import { useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/** Una pregunta de sí o no: sólo el título y dos botones. Sustituye a los avisos del navegador. */
export function Confirm({ title, onYes, onNo }: { title: string; onYes: () => void; onNo: () => void }) {
  return createPortal(
    // Se dibuja en `body`, pero sus toques no le llegan a quien la abrió.
    <div className="veil" role="alertdialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
      <div className="sheet sheet-narrow sheet--ask">
        <h2>{title}</h2>
        <div className="sheet-actions row">
          <button type="button" className="btn-quiet" onClick={onYes}>Sí</button>
          <button type="button" className="btn-main" onClick={onNo}>No</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/** Antes de cerrar algo con cambios sin guardar, pregunta. */
export function useDiscard(dirty: () => boolean): { leave: (go: () => void) => void; question: ReactNode } {
  const [pending, setPending] = useState<(() => void) | null>(null)
  return {
    leave: (go) => { if (dirty()) setPending(() => go); else go() },
    question: pending && (
      <Confirm
        title="Los cambios no se guardarán. ¿Continuar?"
        onYes={() => { setPending(null); pending() }}
        onNo={() => setPending(null)}
      />
    ),
  }
}
