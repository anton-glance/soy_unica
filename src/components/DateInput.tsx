import { useState, type ComponentProps } from 'react'
import { dateMX } from '../lib/format'

/**
 * Toda fecha de la aplicación. En la tableta y el teléfono el navegador la pinta
 * a su modo: vacía sale en blanco, sin formato ni calendario, y llena sale en el
 * idioma del aparato («Dec 25, 2026»). Ahí se dibuja encima «dd/mm/aaaa» con su
 * calendario, y al tocar abre el selector de siempre. En la computadora se queda
 * el campo del navegador, donde se puede teclear.
 */
export function DateInput({ earlyMessage, onChange, className, ...input }: Omit<ComponentProps<'input'>, 'type'> & {
  /** Qué decir si se elige antes de `min`: el selector del iPhone deja hacerlo. */
  earlyMessage?: string
}) {
  const [picked, setPicked] = useState<string | null>(null)
  const value = String(input.value ?? picked ?? input.defaultValue ?? '')
  const early = earlyMessage && picked && input.min && picked < String(input.min)
  return (
    <>
      <span className={`date${value ? '' : ' is-empty'}`}>
        <input
          {...input} type="date" className={`${className ?? ''}${value ? '' : ' mask-empty'}`}
          onChange={(e) => { setPicked(e.currentTarget.value); onChange?.(e) }}
        />
        <span className="date__face" aria-hidden="true">
          {value ? dateMX(value) : 'dd/mm/aaaa'}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4 6.5h16v13H4zM4 10.5h16M8.5 4v4M15.5 4v4" />
          </svg>
        </span>
      </span>
      {early && <p className="err" role="alert">{earlyMessage}</p>}
    </>
  )
}
