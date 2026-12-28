export interface Column {
  /** Lo que mide sin cortar nada. */
  natural: number
  /** Lo que mide su encabezado: de ahí no baja. */
  min: number
  /** Turno para encogerse (1 es la primera); 0 no se encoge. */
  shrink: number
  /** No crece cuando sobra lugar (la foto, el bote de basura). */
  fixed?: boolean
}

/**
 * El ancho de cada columna para que la tabla llene `room`. Si no cabe, se
 * encogen por turnos hasta el ancho de su encabezado; si ni así cabe, la suma
 * sale mayor que `room` y la tabla se desliza.
 */
export function fitColumns(columns: readonly Column[], room: number): number[] {
  const widths = columns.map((c) => Math.max(c.natural, c.min))
  let over = widths.reduce((a, b) => a + b, 0) - Math.floor(room)
  for (const turn of [...new Set(columns.map((c) => c.shrink))].filter((t) => t > 0).sort((a, b) => a - b)) {
    if (over <= 0) break
    const slack = columns.map((c, i) => (c.shrink === turn ? (widths[i] as number) - c.min : 0))
    const total = slack.reduce((a, b) => a + b, 0)
    if (total <= 0) continue
    const take = Math.min(over, total)
    slack.forEach((s, i) => {
      const cut = Math.min(s, Math.ceil((take * s) / total), Math.max(over, 0))
      widths[i] = (widths[i] as number) - cut
      over -= cut
    })
  }
  const grow = columns.map((c, i) => (c.fixed ? 0 : (widths[i] as number)))
  const total = grow.reduce((a, b) => a + b, 0)
  if (over < 0 && total > 0) {
    let left = -over
    const last = grow.map((g) => g > 0).lastIndexOf(true)
    grow.forEach((g, i) => {
      const add = i === last ? left : Math.floor((-over * g) / total)
      widths[i] = (widths[i] as number) + add
      left -= add
    })
  }
  return widths
}
