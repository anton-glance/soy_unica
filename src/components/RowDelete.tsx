import { useState } from 'react'
import { del } from '../lib/api'
import { ActionButton } from './ActionButton'
import { Dialog } from './Dialog'

/**
 * El bote de basura al final de un renglón (sólo la dueña). Gris claro; rojo
 * al pasar el mouse en computadora. Pide confirmar con un simple No / Sí y
 * entonces llama `DELETE path`: el registro deja de verse y de contar, pero no
 * se borra de la base.
 *
 * Va en su propia celda; el clic no abre el renglón.
 */
export function RowDelete({ path, onDeleted, inline }: {
  path: string; onDeleted: () => void | Promise<void>
  /** En una lista que no es tabla: sin `<td>`. */
  inline?: boolean
}) {
  const [asking, setAsking] = useState(false)

  const Wrap = inline ? 'span' : 'td'
  return (
    <Wrap className="row-delete" onClick={(e) => e.stopPropagation()}>
      <button type="button" className="row-delete__btn" aria-label="Eliminar registro" onClick={() => setAsking(true)}>
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 7h16M10 11v6M14 11v6M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />
        </svg>
      </button>
      {asking && (
        <Dialog
          title="Eliminar registro"
          onCancel={() => setAsking(false)}
          closeLabel="No"
          narrow
          actions={
            <>
              <button type="button" className="btn-quiet" onClick={() => setAsking(false)}>No</button>
              <ActionButton
                done="Eliminado"
                onAction={async () => {
                  await del(path)
                  setAsking(false)
                  await onDeleted()
                }}
              >
                Sí
              </ActionButton>
            </>
          }
        >
          <p>¿Seguro que quieres eliminar este registro?</p>
        </Dialog>
      )}
    </Wrap>
  )
}
