import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { fitColumns } from '../lib/fitColumns'

/** Lo que pide el texto de un encabezado, con su margen. */
function headerWidth(th: HTMLElement): number {
  const range = document.createRange()
  range.selectNodeContents(th)
  const { paddingLeft, paddingRight } = getComputedStyle(th)
  return Math.ceil(range.getBoundingClientRect().width + parseFloat(paddingLeft) + parseFloat(paddingRight)) + 1
}

/**
 * Toda tabla ocupa el ancho que hay. Si no cabe, sus columnas se encogen por
 * turnos (`data-shrink` en el encabezado) y lo que no alcanza se corta con «…»;
 * ninguna baja del ancho de su nombre. Si ni así cabe, se desliza dentro de su
 * cuadro, en los dos sentidos, para que el encabezado siga a la vista.
 *
 * `data-cap` y `data-floor`: lo más y lo menos que mide una columna de texto
 * largo, que se parte en renglones en vez de cortarse.
 */
export function ScrollTable({ children, className = '' }: { children: ReactNode; className?: string }) {
  const box = useRef<HTMLDivElement>(null)
  const [scroll, setScroll] = useState(false)

  const measure = useCallback(() => {
    const el = box.current as HTMLDivElement
    const table = el.firstElementChild as HTMLTableElement
    // El margen lateral puede venir como `padding`: no es lugar para la tabla.
    const { paddingLeft, paddingRight } = getComputedStyle(el)
    const room = el.offsetWidth - parseFloat(paddingLeft) - parseFloat(paddingRight)
    const heads = [...(table.tHead?.rows[0]?.cells ?? [])]
    table.classList.add('tbl--measure')
    table.style.width = ''
    heads.forEach((th) => { th.style.width = '' })
    const columns = heads.map((th) => {
      const natural = Math.ceil(th.getBoundingClientRect().width) + 1
      const bare = th.textContent === ''
      return {
        natural: Math.min(natural, Number(th.dataset.cap ?? Infinity)),
        min: bare ? natural : Math.max(headerWidth(th), Number(th.dataset.floor ?? 0)),
        shrink: Number(th.dataset.shrink ?? 0),
        fixed: bare,
      }
    })
    const widths = fitColumns(columns, room)
    const total = widths.reduce((a, b) => a + b, 0)
    heads.forEach((th, i) => { th.style.width = `${widths[i]}px` })
    table.style.width = `${total}px`
    table.classList.remove('tbl--measure')
    setScroll(total > room + 1)
  }, [])

  // Con cada cambio de renglones, y cuando cambia el ancho o llegan las letras.
  useLayoutEffect(measure)
  useEffect(() => {
    const el = box.current as HTMLDivElement
    let width = el.offsetWidth
    const watch = new ResizeObserver(() => {
      if (el.offsetWidth === width) return
      width = el.offsetWidth
      measure()
    })
    watch.observe(el)
    let gone = false
    void document.fonts.ready.then(() => { if (!gone) measure() })
    return () => { gone = true; watch.disconnect() }
  }, [measure])

  return <div ref={box} className={`tbl-scroll${scroll ? ' is-scroll' : ''} ${className}`}>{children}</div>
}
