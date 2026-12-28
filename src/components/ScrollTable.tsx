import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

/**
 * Una tabla que no cabe se desliza sola, sin partir el texto ni ensanchar la
 * pantalla. Si cabe, no es un cuadro aparte: su encabezado se pega a la barra al
 * bajar la página. Si no cabe, se desliza dentro de su cuadro, en los dos
 * sentidos, para que el encabezado siga a la vista.
 */
export function ScrollTable({ children, className = '' }: { children: ReactNode; className?: string }) {
  const box = useRef<HTMLDivElement>(null)
  const [scroll, setScroll] = useState(false)
  useLayoutEffect(() => {
    const el = box.current as HTMLDivElement
    const measure = () => {
      // El margen lateral puede venir como `padding`: no es lugar para la tabla.
      const { paddingLeft, paddingRight } = getComputedStyle(el)
      const room = el.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight)
      setScroll((el.firstElementChild as HTMLElement).offsetWidth > room + 1)
    }
    const watch = new ResizeObserver(measure)
    watch.observe(el)
    watch.observe(el.firstElementChild as HTMLElement)
    measure()
    return () => watch.disconnect()
  }, [])
  return <div ref={box} className={`tbl-scroll${scroll ? ' is-scroll' : ''} ${className}`}>{children}</div>
}
