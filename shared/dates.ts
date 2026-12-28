/** Cuentas de fechas 'YYYY-MM-DD', las mismas en la tableta y en el Worker. */

export function toUTC(date: string): Date {
  return new Date(`${date}T00:00:00Z`)
}

/**
 * Suma meses conservando el día, recortando al último día del mes destino:
 * 31 de enero + 1 mes = 28 (o 29) de febrero. Es como cuenta la tienda.
 */
export function addMonths(date: string, months: number): string {
  const d = toUTC(date)
  const day = d.getUTCDate()
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1))
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate()
  target.setUTCDate(Math.min(day, lastDay))
  return target.toISOString().slice(0, 10)
}

/** Días completos de `from` a `to`; negativo si `to` es anterior. */
export function daysBetween(from: string, to: string): number {
  return Math.round((toUTC(to).getTime() - toUTC(from).getTime()) / 86_400_000)
}
