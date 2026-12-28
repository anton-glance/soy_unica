import { useState, type ReactNode } from 'react'
import { ApiError, OfflineError } from '../lib/api'
import { Confirm } from './Confirm'

/**
 * Un botón que hace un cambio. Siempre muestra los tres estados: cargando,
 * hecho y error, y el error dice qué hacer, no sólo qué falló.
 */
export function ActionButton({
  children, onAction, className = 'btn-main', done = 'Listo', disabled, confirm,
}: {
  children: ReactNode
  onAction: () => Promise<unknown>
  className?: string
  done?: string
  disabled?: boolean
  /** Pregunta de sí o no antes de hacerlo. */
  confirm?: string
}) {
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle')
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function run() {
    setAsking(false)
    setState('busy')
    setError(null)
    try {
      await onAction()
      setState('done')
      window.setTimeout(() => setState((s) => (s === 'done' ? 'idle' : s)), 2000)
    } catch (err) {
      setState('idle')
      setError(
        err instanceof ApiError || err instanceof OfflineError
          ? err.message
          : 'Algo falló. Vuelve a intentar; si sigue igual, avísale a la dueña.',
      )
    }
  }

  return (
    <>
      {/* El error va arriba del botón: es donde se está mirando al tocarlo. */}
      {error && <p className="err err--action" role="alert">{error}</p>}
      <button type="button" className={className} onClick={() => { if (confirm) setAsking(true); else void run() }} disabled={disabled || state === 'busy'}>
        {state === 'busy' && <span className="spinner" aria-hidden="true" />}
        {state === 'busy' ? 'Guardando…' : state === 'done' ? done : children}
      </button>
      {asking && confirm && <Confirm title={confirm} onYes={() => void run()} onNo={() => setAsking(false)} />}
    </>
  )
}
