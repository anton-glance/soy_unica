import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

/**
 * Lo que está a medio escribir en la pantalla. Cada formulario se apunta aquí y
 * <Screen> pregunta antes de salir. Los diálogos no: a ellos se les dice con
 * `dirty`, y preguntan al cerrarse.
 */
type Check = () => boolean
const checks = new Set<RefObject<Check>>()

export const hasUnsaved = (): boolean => [...checks].some((c) => c.current())

export function useUnsaved(dirty: boolean | Check): void {
  const check = useRef<Check>(() => false)
  useEffect(() => { check.current = typeof dirty === 'function' ? dirty : () => dirty })
  useEffect(() => {
    checks.add(check)
    return () => { checks.delete(check) }
  }, [])
}

/** Un formulario que se queda en pantalla al guardar. Regresa cómo decir «ya se guardó». */
export function useEdits(form: unknown): () => void {
  const now = JSON.stringify(form)
  const [saved, setSaved] = useState(now)
  useUnsaved(now !== saved)
  return () => setSaved(now)
}

const read = (form: HTMLFormElement) => JSON.stringify([...new FormData(form)])

/** ¿Cambió algo en un formulario sin estado de React? Se lee al preguntar, así cuenta lo autocompletado. */
export function useFormDirty(form: RefObject<HTMLFormElement | null>): Check {
  const start = useRef<string | null>(null)
  useEffect(() => { start.current = form.current && read(form.current) }, [form])
  return useCallback(() => form.current !== null && read(form.current) !== start.current, [form])
}
